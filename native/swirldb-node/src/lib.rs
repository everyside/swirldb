// Copyright 2025 Everyside Innovations, LLC
// SPDX-License-Identifier: Apache-2.0

//! Node.js WASM bindings for SwirlDB
//!
//! Simplified version without browser-specific storage (localStorage, IndexedDB)
//! Uses in-memory storage only for now.

use automerge::ScalarValue;
use js_sys::{Function, Uint8Array};
use std::cell::RefCell;
use std::rc::Rc;
use swirldb_core::core::SwirlDB as CoreSwirlDB;
use swirldb_core::protocol::Message;
use wasm_bindgen::prelude::*;

thread_local! {
    #[allow(clippy::type_complexity)]
    static OBSERVERS: RefCell<Vec<(usize, String, Function, Option<ScalarValue>)>> = const { RefCell::new(Vec::new()) };
    static NEXT_ID: RefCell<usize> = const { RefCell::new(0) };
}

/// Fire all observers for a database
fn fire_all_observers(db_id: usize, core: &CoreSwirlDB) {
    OBSERVERS.with(|observers| {
        let mut observers_ref = observers.borrow_mut();

        for (id, path, callback, last_value) in observers_ref.iter_mut() {
            if *id != db_id {
                continue;
            }

            // Get current value
            let current_value = core.get_path(path);

            // Only fire if value changed
            if let Some(ref last) = last_value {
                if let Some(ref current) = current_value {
                    if last == current {
                        continue; // Value unchanged, skip callback
                    }
                }
            }

            let js_value = match core.get_value(path) {
                Some(value) => {
                    let json_str = value.to_string();
                    match js_sys::JSON::parse(&json_str) {
                        Ok(js_val) => js_val,
                        Err(_) => JsValue::NULL,
                    }
                }
                None => JsValue::NULL,
            };

            let _ = callback.call1(&JsValue::NULL, &js_value);

            // Update last_value for change detection
            *last_value = current_value;
        }
    });
}

/// Node.js WASM wrapper around core SwirlDB
#[wasm_bindgen]
pub struct SwirlDB {
    core: Rc<CoreSwirlDB>,
    id: usize,
}

#[wasm_bindgen]
impl SwirlDB {
    /// Create a new SwirlDB instance with in-memory storage
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        console_error_panic_hook::set_once();

        let id = NEXT_ID.with(|next_id| {
            let id = *next_id.borrow();
            *next_id.borrow_mut() += 1;
            id
        });

        Self {
            core: Rc::new(CoreSwirlDB::new()),
            id,
        }
    }

    /// Set a value at a path
    ///
    /// # Example
    /// ```js
    /// db.setPath('user.name', 'Alice');
    /// db.setPath('user.age', 30);
    /// db.setPath('tags', ['rust', 'wasm']);
    /// ```
    #[wasm_bindgen(js_name = setPath)]
    pub fn set_path(&self, path: &str, value: JsValue) -> Result<(), JsValue> {
        // Convert JsValue to ScalarValue or complex type
        if value.is_null() || value.is_undefined() {
            self.core.set_path(path, ScalarValue::Null)
                .map_err(|e| JsValue::from_str(&format!("Failed to set value: {}", e)))?;
            fire_all_observers(self.id, &self.core);
            return Ok(());
        }

        // Try to convert from JS to Rust type
        if let Some(s) = value.as_string() {
            self.core.set_path(path, ScalarValue::Str(s.into()))
                .map_err(|e| JsValue::from_str(&format!("Failed to set value: {}", e)))?;
        } else if let Some(b) = value.as_bool() {
            self.core.set_path(path, ScalarValue::Boolean(b))
                .map_err(|e| JsValue::from_str(&format!("Failed to set value: {}", e)))?;
        } else if let Some(n) = value.as_f64() {
            if n.fract() == 0.0 && n >= i64::MIN as f64 && n <= i64::MAX as f64 {
                self.core.set_path(path, ScalarValue::Int(n as i64))
                    .map_err(|e| JsValue::from_str(&format!("Failed to set value: {}", e)))?;
            } else {
                self.core.set_path(path, ScalarValue::F64(n))
                    .map_err(|e| JsValue::from_str(&format!("Failed to set value: {}", e)))?;
            }
        } else {
            // For complex types (arrays, objects), convert to JSON string first
            let json_str = js_sys::JSON::stringify(&value)
                .map_err(|_| JsValue::from_str("Failed to stringify value"))?
                .as_string()
                .ok_or_else(|| JsValue::from_str("JSON stringify returned null"))?;

            // Parse JSON and set complex value
            match serde_json::from_str::<serde_json::Value>(&json_str) {
                Ok(json_value) => {
                    self.core.set_value(path, json_value)
                        .map_err(|e| JsValue::from_str(&format!("Failed to set value: {}", e)))?;
                }
                Err(e) => {
                    return Err(JsValue::from_str(&format!("Failed to parse JSON: {}", e)));
                }
            }
        }

        // Fire observers after mutation
        fire_all_observers(self.id, &self.core);

        Ok(())
    }

    /// Get a value at a path
    ///
    /// # Example
    /// ```js
    /// const name = db.getPath('user.name');
    /// const age = db.getPath('user.age');
    /// ```
    #[wasm_bindgen(js_name = getPath)]
    pub fn get_path(&self, path: &str) -> JsValue {
        match self.core.get_value(path) {
            Some(value) => {
                // Convert to JSON string, then parse in JavaScript
                let json_str = value.to_string();
                match js_sys::JSON::parse(&json_str) {
                    Ok(js_val) => js_val,
                    Err(_) => JsValue::NULL,
                }
            }
            None => JsValue::NULL,
        }
    }

    /// Observe changes to a path
    ///
    /// # Example
    /// ```js
    /// db.observe('user.name', (value) => {
    ///   console.log('Name changed:', value);
    /// });
    /// ```
    #[wasm_bindgen]
    pub fn observe(&self, path: &str, callback: Function) {
        OBSERVERS.with(|observers| {
            let mut observers_ref = observers.borrow_mut();

            // Get initial value
            let initial_value = self.core.get_path(path);

            observers_ref.push((self.id, path.to_string(), callback, initial_value));
        });
    }

    /// Manually trigger observer checks
    ///
    /// Call this after making multiple changes to fire observers
    #[wasm_bindgen(js_name = checkObservers)]
    pub fn check_observers(&self) {
        fire_all_observers(self.id, &self.core);
    }

    /// Save the entire document state to bytes
    ///
    /// # Example
    /// ```js
    /// const bytes = db.saveState();
    /// // Later...
    /// db.loadState(bytes);
    /// ```
    #[wasm_bindgen(js_name = saveState)]
    pub fn save_state(&self) -> Uint8Array {
        let bytes = self.core.save_state();
        Uint8Array::from(&bytes[..])
    }

    /// Load document state from bytes
    #[wasm_bindgen(js_name = loadState)]
    pub fn load_state(&self, bytes: &[u8]) -> Result<(), JsValue> {
        self.core
            .load_state(bytes)
            .map_err(|e| JsValue::from_str(&format!("Failed to load state: {}", e)))?;

        // Fire all observers after loading
        fire_all_observers(self.id, &self.core);

        Ok(())
    }

    /// Get all changes from the document
    #[wasm_bindgen(js_name = getChanges)]
    pub fn get_changes(&self) -> Vec<Uint8Array> {
        self.core
            .get_changes()
            .into_iter()
            .map(|change| Uint8Array::from(&change[..]))
            .collect()
    }

    /// Get changes since given heads (incremental sync)
    #[wasm_bindgen(js_name = getChangesSince)]
    pub fn get_changes_since(&self, heads: Vec<Uint8Array>) -> Vec<Uint8Array> {
        let heads_vec: Vec<Vec<u8>> = heads
            .iter()
            .map(|arr| arr.to_vec())
            .collect();

        self.core
            .get_changes_since(&heads_vec)
            .into_iter()
            .map(|change| Uint8Array::from(&change[..]))
            .collect()
    }

    /// Get current document heads (for sync)
    #[wasm_bindgen(js_name = getHeads)]
    pub fn get_heads(&self) -> Uint8Array {
        let heads = self.core.get_heads();
        let heads_bytes: Vec<u8> = heads.into_iter().flatten().collect();
        Uint8Array::from(&heads_bytes[..])
    }

    /// Get current heads as an array (compatible with getChangesSince)
    #[wasm_bindgen(js_name = getHeadsArray)]
    pub fn get_heads_array(&self) -> Vec<Uint8Array> {
        self.core
            .get_heads()
            .into_iter()
            .map(|head| Uint8Array::from(&head[..]))
            .collect()
    }

    /// Apply changes to the document (merges instead of replacing)
    #[wasm_bindgen(js_name = applyChanges)]
    pub fn apply_changes(&self, changes: Vec<Uint8Array>) -> Result<(), JsValue> {
        let changes_vec: Vec<Vec<u8>> = changes
            .iter()
            .map(|arr| arr.to_vec())
            .collect();

        self.core
            .apply_changes(changes_vec)
            .map_err(|e| JsValue::from_str(&format!("Failed to apply changes: {}", e)))?;

        // Fire all observers after applying changes
        fire_all_observers(self.id, &self.core);

        Ok(())
    }

    /// Encode a Connect message using the canonical protocol encoder
    #[wasm_bindgen(js_name = encodeConnectMessage)]
    pub fn encode_connect_message(
        &self,
        client_id: String,
        subscriptions: Vec<String>,
        heads: &[u8],
    ) -> Uint8Array {
        let msg = Message::Connect {
            client_id,
            subscriptions,
            heads: heads.to_vec(),
        };
        let bytes = msg.encode();
        Uint8Array::from(&bytes[..])
    }

    /// Encode a Push message using the canonical protocol encoder
    #[wasm_bindgen(js_name = encodePushMessage)]
    pub fn encode_push_message(&self, heads: &[u8], changes: Vec<Uint8Array>) -> Uint8Array {
        let changes_vec: Vec<Vec<u8>> = changes.iter().map(|arr| arr.to_vec()).collect();

        let msg = Message::Push {
            heads: heads.to_vec(),
            changes: changes_vec,
        };
        let bytes = msg.encode();
        Uint8Array::from(&bytes[..])
    }

    /// Decode a message using the canonical protocol decoder
    #[wasm_bindgen(js_name = decodeMessage)]
    pub fn decode_message(&self, data: &[u8]) -> Result<JsValue, JsValue> {
        let msg = Message::decode(data)
            .map_err(|e| JsValue::from_str(&format!("Failed to decode message: {}", e)))?;

        // Convert Message to a JS object
        let obj = js_sys::Object::new();

        match msg {
            Message::Sync { heads, changes } => {
                js_sys::Reflect::set(&obj, &"type".into(), &"Sync".into())?;
                js_sys::Reflect::set(&obj, &"heads".into(), &Uint8Array::from(&heads[..]).into())?;
                let changes_array = js_sys::Array::new();
                for change in changes {
                    changes_array.push(&Uint8Array::from(&change[..]));
                }
                js_sys::Reflect::set(&obj, &"changes".into(), &changes_array.into())?;
            }
            Message::Broadcast {
                from_client_id,
                changes,
                affected_paths,
            } => {
                js_sys::Reflect::set(&obj, &"type".into(), &"Broadcast".into())?;
                js_sys::Reflect::set(&obj, &"fromClientId".into(), &from_client_id.into())?;
                let changes_array = js_sys::Array::new();
                for change in changes {
                    changes_array.push(&Uint8Array::from(&change[..]));
                }
                js_sys::Reflect::set(&obj, &"changes".into(), &changes_array.into())?;
                let paths_array = js_sys::Array::new();
                for path in affected_paths {
                    paths_array.push(&path.into());
                }
                js_sys::Reflect::set(&obj, &"affectedPaths".into(), &paths_array.into())?;
            }
            Message::PushAck { heads } => {
                js_sys::Reflect::set(&obj, &"type".into(), &"PushAck".into())?;
                js_sys::Reflect::set(&obj, &"heads".into(), &Uint8Array::from(&heads[..]).into())?;
            }
            Message::Error { message } => {
                js_sys::Reflect::set(&obj, &"type".into(), &"Error".into())?;
                js_sys::Reflect::set(&obj, &"message".into(), &message.into())?;
            }
            _ => {
                js_sys::Reflect::set(&obj, &"type".into(), &"Unknown".into())?;
            }
        }

        Ok(obj.into())
    }
}

impl Default for SwirlDB {
    fn default() -> Self {
        Self::new()
    }
}
