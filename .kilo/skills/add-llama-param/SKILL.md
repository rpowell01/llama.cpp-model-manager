# Adding a New llama-server Command Line Parameter

This skill documents every file and location that must be updated to add a new llama-server command line parameter to the llama.cpp Model Manager. Follow all steps in order for a single-pass implementation.

## Overview of Architecture

The system has these layers:
1. **config.py** — `DEFAULTS` dict: default values for all parameters
2. **models.py** — Model creation: populates defaults for new models from `DEFAULTS`
3. **remote_client.py** — `Model` dataclass + `from_dict()`: data transfer object
4. **routes/models.py** — `allowed_fields` set: determines which fields can be saved via API
5. **routes/lifecycle.py** — `meta` dict construction: transfers Model attributes to meta for command building
6. **processes.py** — `build_cmd()`: actually builds the llama-server command line
7. **ui-controls.js** — UI rendering (`addEditable`) + save logic + `DEFAULTS` object
8. **kilo_config.py** — Kilo Code config generation (if applicable)

---

## Step-by-Step Checklist

### 1. config.py — Add Default Value

**File:** `webapp/config.py`
**Location:** `DEFAULTS` dict (around line 147)

Add the new parameter with its default value:
```python
DEFAULTS: dict[str, Any] = {
    # ... existing defaults ...
    "my_new_param": "default_value",  # or 0, False, "", etc.
}
```

If the parameter is a flag (boolean that adds a CLI flag when True):
```python
"my_flag_param": False,
```

If the parameter takes a value:
```python
"my_value_param": "default",  # string
"my_int_param": 4096,        # int
"my_float_param": 0.7,       # float
```

---

### 2. models.py — Add to New Model Creation

**File:** `webapp/models.py`
**Location:** Two places where new models are created from DEFAULTS (around lines 535-615 and 660-700)

Add the field to both model creation blocks:
```python
"my_new_param": DEFAULTS["my_new_param"],
```

Search for existing similar fields to find the exact insertion points. Look for patterns like:
```python
"chat_template_file": DEFAULTS["chat_template_file"],
```

---

### 3. remote_client.py — Add to Model Dataclass and from_dict

**File:** `webapp/remote_client.py`

**3a. Model dataclass** (around line 55-180): Add field with default:
```python
@dataclass
class Model:
    # ... existing fields ...
    my_new_param: str = ""  # or int = 0, bool = False, etc.
```

**3b. from_dict()** (around line 178-300): Add extraction:
```python
my_new_param=data.get("my_new_param", ""),
```

Place it near related fields (e.g., after `chat_template_file`).

---

### 4. routes/models.py — Add to allowed_fields

**File:** `webapp/routes/models.py`
**Location:** `allowed_fields` dict (around line 200-308)

Add the field with its type:
```python
allowed_fields = {
    # ... existing fields ...
    "my_new_param": str,  # or int, bool, float, list, dict
}
```

This is **critical** — without this, the UI save will silently drop the value.

---

### 5. routes/lifecycle.py — Add to meta Construction

**File:** `webapp/routes/lifecycle.py`
**Location:** The `meta = {...}` dict construction (around lines 293-400)

Add the field transfer from `model_dict`:
```python
meta = {
    # ... existing fields ...
    "my_new_param": getattr(model_dict, 'my_new_param', ''),
    # or with DEFAULTS fallback:
    "my_new_param": getattr(model_dict, 'my_new_param', DEFAULTS.get("my_new_param", "")),
}
```

Place it near related fields.

---

### 6. processes.py — Add to build_cmd()

**File:** `webapp/processes.py`
**Location:** `build_cmd()` function (around line 909+)

Add the command-line building logic. Patterns:

**For a boolean flag:**
```python
if meta.get("my_flag_param", DEFAULTS["my_flag_param"]):
    cmd += ["--my-flag"]
```

**For a value parameter:**
```python
my_val = meta.get("my_new_param", DEFAULTS["my_new_param"])
if my_val:  # or if my_val is not None
    cmd += ["--my-param", str(my_val)]
```

**For a conditional parameter (only include if another flag is set):**
```python
if meta.get("use_my_params", DEFAULTS["use_my_params"]):
    cmd += ["--my-param", str(meta.get("my_new_param", DEFAULTS["my_new_param"]))]
```

**For a parameter that maps to a llama-server option with different name:**
```python
if meta.get("my_param"):
    cmd += ["--llama-param-name", str(meta["my_param"])]
```

Place it in the appropriate section (Agent/Tool, Generation/Sampling, CPU optimizations, etc.).

Also ensure `DEFAULTS` is imported (it already is at line 913).

---

### 7. ui-controls.js — UI Rendering, Save, and DEFAULTS

**File:** `webapp/static/js/ui-controls.js`

**7a. UI Rendering** (around line 1540-1560): Add `addEditable` call in the properties panel:
```javascript
addEditable("My New Param", "my_new_param", data.my_new_param || "", "text");
```

For different input types:
- Text: `"text"`
- Number: `"number"`
- Checkbox: `"checkbox"`
- Select dropdown: `"select"` (with options)
- File browse: `addEditableWithBrowse("Label", "field", data.field, "file")`

Place it in the appropriate section of the panel.

**7b. DEFAULTS object** (around line 1900-1970): Add default value:
```javascript
'my_new_param': '',
```

**7c. Save logic**: The save function iterates over all `.meta-input` elements and collects their values. No additional code needed if the field uses `addEditable` — it's automatically included. But verify the field is NOT in `genParamFields` unless it's a generation parameter (line ~2223).

**7d. If the field needs special handling in save** (e.g., null for cleared values), add to the appropriate list.

---

### 8. kilo_config.py (if applicable)

**File:** `webapp/kilo_config.py`

If the parameter affects Kilo Code configuration, add it to the config generation logic (around lines 13-122).

---

### 9. templates/index.html (if needed)

**File:** `webapp/templates/index.html`

If the parameter needs a UI element in the main page (not just the properties panel), add it here. Most parameters are in the properties panel via `addEditable`, so this is usually not needed.

---

## Verification Checklist

After making all changes:

1. **Syntax check:**
   ```bash
   python3 -m py_compile webapp/config.py webapp/models.py webapp/remote_client.py webapp/routes/models.py webapp/routes/lifecycle.py webapp/processes.py
   node --check webapp/static/js/ui-controls.js
   ```

2. **Functional test:**
   - Start the server
   - Open model properties panel
   - Enter a value in the new field
   - Click Save
   - Verify the value appears in `webapp/data/models.json`
   - Start the model
   - Verify the parameter appears in the launch command

3. **Check the full chain:**
   ```python
   import sys
   sys.path.insert(0, '.')
   from webapp.models import load_models_cache, get_models
   load_models_cache()
   from webapp.remote_client import Model
   from webapp.processes import build_cmd
   models = get_models()
   for name, meta in models.items():
       if 'your-model' in name:
           model = Model.from_dict({**meta, 'name': name})
           meta_dict = {k: getattr(model, k, meta.get(k)) for k in ['your_new_field']}
           meta_dict.update(meta)
           cmd = build_cmd(name, meta.get('port', 9931), meta_dict)
           print('Has param:', 'your-param' in cmd)
           break
   ```

---

## Common Pitfalls

1. **Missing from `allowed_fields`** — The value won't be saved to models.json. This was the root cause of the `custom_model_start_param` issue.

2. **Missing from `Model` dataclass** — `from_dict` will fail or the attribute won't exist on `model_dict`.

3. **Missing from `meta` construction in lifecycle.py** — The value won't reach `build_cmd()` even if it's in models.json. This was the second root cause of the `custom_model_start_param` issue.

4. **Missing from `models.py` new model creation** — New models won't have the field, causing `KeyError` or `None` values.

5. **Missing from UI DEFAULTS** — The field will show `undefined` in the UI.

6. **Not exporting to `window`** — If the UI needs to access the value globally, ensure it's exported.

7. **Cache not reloaded** — After saving, the server's in-memory cache must be updated. The save endpoint calls `save_models()` which should update the cache, but verify.

8. **Server not restarted** — After backend changes, restart the Flask server to pick up new code.

---

## File Summary

| # | File | What to Add |
|---|------|-------------|
| 1 | `webapp/config.py` | Default value in `DEFAULTS` dict |
| 2 | `webapp/models.py` | Field in both new-model creation blocks |
| 3 | `webapp/remote_client.py` | Field in `Model` dataclass + `from_dict()` |
| 4 | `webapp/routes/models.py` | Field in `allowed_fields` dict |
| 5 | `webapp/routes/lifecycle.py` | Field in `meta` dict construction |
| 6 | `webapp/processes.py` | Command building logic in `build_cmd()` |
| 7 | `webapp/static/js/ui-controls.js` | `addEditable` call + DEFAULTS entry |
| 8 | `webapp/kilo_config.py` | (if applicable) Config generation |
| 9 | `webapp/templates/index.html` | (if needed) Main page UI element |
