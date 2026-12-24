use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

fn read_head(path: &str, n: usize) -> Result<Vec<u8>, String> {
    let mut f = File::open(path).map_err(|e| format!("No se pudo abrir archivo: {}", e))?;
    let mut buf = vec![0u8; n];
    let read = f.read(&mut buf).map_err(|e| format!("No se pudo leer archivo: {}", e))?;
    buf.truncate(read);
    Ok(buf)
}

fn read_tail(path: &str, n: usize) -> Vec<u8> {
    let mut f = match File::open(path) { Ok(v) => v, Err(_) => return Vec::new() };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let start = len.saturating_sub(n as u64);
    if f.seek(SeekFrom::Start(start)).is_err() { return Vec::new(); }
    let mut buf = Vec::new();
    let _ = f.read_to_end(&mut buf);
    buf
}

fn ext_of(path: &str) -> String {
    Path::new(path)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_lowercase()
}

fn contains_bytes(hay: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() { return None; }
    hay.windows(needle.len()).position(|w| w == needle)
}

fn contains_bytes_ci(hay: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || hay.len() < needle.len() { return false; }
    let nlow: Vec<u8> = needle.iter().map(|b| b.to_ascii_lowercase()).collect();
    hay.windows(nlow.len()).any(|w| w.iter().zip(nlow.iter()).all(|(a,b)| a.to_ascii_lowercase() == *b))
}

fn is_text_like(buf: &[u8]) -> bool {
    if buf.is_empty() { return true; }
    let sample = &buf[..buf.len().min(1024)];
    let bad = sample.iter().filter(|&&b| b == 0 || (b < 0x09) || (b > 0x0D && b < 0x20 && b != 0x1B)).count();
    bad * 10 < sample.len() // <10% control bytes
}

#[tauri::command]
pub async fn inspect_document_header(path: String) -> Result<serde_json::Value, String> {
    let head = read_head(&path, 64)?;
    let ext = ext_of(&path);
    let lower_name = Path::new(&path).file_name().and_then(|s| s.to_str()).unwrap_or("").to_lowercase();

    let mut detected_type = "unknown".to_string();
    let mut mime_guess = "application/octet-stream".to_string();
    let mut is_executable = false;

    if head.starts_with(b"%PDF-") {
        detected_type = "pdf".into(); mime_guess = "application/pdf".into();
    } else if head.starts_with(b"%SDR\x02") || head.starts_with(b"%SDRLCK1") || ext == "sdr" || ext == "sdrpack" {
        detected_type = "sandra_sdr".into(); mime_guess = "application/x-sandra-sdr".into();
    } else if head.starts_with(b"%SSE") {
        detected_type = "sse_pdf".into(); mime_guess = "application/pdf".into();
    } else if head.starts_with(b"MZ") {
        detected_type = "pe_executable".into(); mime_guess = "application/x-msdownload".into(); is_executable = true;
    } else if head.starts_with(b"\x7fELF") {
        detected_type = "elf_executable".into(); mime_guess = "application/x-executable".into(); is_executable = true;
    } else if head.starts_with(&[0xFE, 0xED, 0xFA, 0xCE]) || head.starts_with(&[0xFE, 0xED, 0xFA, 0xCF])
        || head.starts_with(&[0xCF, 0xFA, 0xED, 0xFE]) || head.starts_with(&[0xCA, 0xFE, 0xBA, 0xBE]) {
        detected_type = "macho_executable".into(); mime_guess = "application/x-mach-binary".into(); is_executable = true;
    } else if head.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        detected_type = "png".into(); mime_guess = "image/png".into();
    } else if head.starts_with(&[0xFF, 0xD8, 0xFF]) {
        detected_type = "jpeg".into(); mime_guess = "image/jpeg".into();
    } else if head.starts_with(b"GIF87a") || head.starts_with(b"GIF89a") {
        detected_type = "gif".into(); mime_guess = "image/gif".into();
    } else if head.starts_with(b"RIFF") && head.len() >= 12 && &head[8..12] == b"WEBP" {
        detected_type = "webp".into(); mime_guess = "image/webp".into();
    } else if head.starts_with(b"PK\x03\x04") || head.starts_with(b"PK\x05\x06") || head.starts_with(b"PK\x07\x08") {
        detected_type = "zip_container".into(); mime_guess = "application/zip".into();
    } else if head.starts_with(b"Rar!\x1A\x07") {
        detected_type = "rar".into(); mime_guess = "application/vnd.rar".into();
    } else if head.starts_with(&[0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C]) {
        detected_type = "7z".into(); mime_guess = "application/x-7z-compressed".into();
    } else if head.starts_with(&[0x1F, 0x8B]) {
        detected_type = "gzip".into(); mime_guess = "application/gzip".into();
    } else if head.starts_with(&[0x28, 0xB5, 0x2F, 0xFD]) {
        detected_type = "zstd".into(); mime_guess = "application/zstd".into();
    } else if head.starts_with(b"{\\rtf") {
        detected_type = "rtf".into(); mime_guess = "application/rtf".into();
    } else if is_text_like(&head) {
        detected_type = "text".into(); mime_guess = "text/plain".into();
    }

    // double extension check
    let parts: Vec<&str> = lower_name.split('.').collect();
    let dangerous_exts = ["exe","dll","bat","cmd","ps1","vbs","js","msi","scr","com","pif","jar","sh","bash","elf","bin","so","dylib","app"];
    let double_ext = parts.len() >= 3 && dangerous_exts.contains(&parts.last().copied().unwrap_or(""));

    let doc_exts = ["pdf","doc","docx","xls","xlsx","ppt","pptx","png","jpg","jpeg","gif","webp","txt","csv","json","md","xml","html","htm","rtf","zip","7z","rar","gz","zst","sse","sdr"];
    let declared_is_doc = doc_exts.contains(&ext.as_str());
    let declared_is_exec = dangerous_exts.contains(&ext.as_str());

    let mut mismatch = false;
    let mut reason = String::new();
    if is_executable && declared_is_doc {
        mismatch = true;
        reason = format!("La extensión .{} no coincide con un ejecutable real ({})", ext, detected_type);
    } else if detected_type == "pdf" && ext != "pdf" && ext != "sse" && declared_is_exec {
        mismatch = true;
        reason = "Contenido PDF dentro de extensión ejecutable".into();
    } else if ext == "pdf" && detected_type != "pdf" && detected_type != "sse_pdf" && detected_type != "text" && detected_type != "unknown" {
        mismatch = true;
        reason = format!("Archivo declarado .pdf pero cabecera detectada: {}", detected_type);
    } else if ext == "sse" && is_executable {
        mismatch = true;
        reason = format!("Archivo .sse contiene cabecera ejecutable: {}", detected_type);
    } else if (ext == "sdr" || ext == "sdrpack") && is_executable {
        mismatch = true;
        reason = format!("Archivo .sdr contiene cabecera ejecutable: {}", detected_type);
    }
    if double_ext {
        mismatch = true;
        reason = if reason.is_empty() { "Doble extensión potencialmente engañosa".into() } else { format!("{}; doble extensión", reason) };
    }
    if declared_is_exec {
        is_executable = true;
        if reason.is_empty() { reason = "Extensión ejecutable/script no permitida en correo seguro".into(); }
        mismatch = true;
    }

    Ok(serde_json::json!({
        "detected_type": detected_type,
        "declared_ext": ext,
        "mime_guess": mime_guess,
        "is_executable": is_executable,
        "mismatch": mismatch,
        "double_extension": double_ext,
        "reason": reason,
        "file_name": lower_name
    }))
}
#[tauri::command]
pub async fn scan_file_threats(path: String, max_bytes: Option<u64>) -> Result<serde_json::Value, String> {
    let mut f = File::open(&path).map_err(|e| format!("No se pudo abrir archivo: {}", e))?;
    let meta = f.metadata().map_err(|e| e.to_string())?;
    let len = meta.len();
    let limit = max_bytes.unwrap_or(8 * 1024 * 1024).min(len);
    let mut head = vec![0u8; limit as usize];
    let n = f.read(&mut head).map_err(|e| e.to_string())?;
    head.truncate(n);
    let tail = read_tail(&path, 1024 * 1024);

    let mut threats: Vec<serde_json::Value> = Vec::new();
    let ext = ext_of(&path);
    if ext == "sdr" || ext == "sdrpack" {
        return Ok(serde_json::json!({
            "clean": true,
            "threats": [],
            "scanned_bytes": len,
            "note": "Contenedor cifrado Sandra (.sdr)"
        }));
    }
    let lower_name = Path::new(&path).file_name().and_then(|s| s.to_str()).unwrap_or("").to_lowercase();

    // EICAR
    let eicar = b"X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";
    if let Some(off) = contains_bytes(&head, eicar).or_else(|| contains_bytes(&tail, eicar)) {
        threats.push(serde_json::json!({"code":"EICAR","detail":"Firma de prueba EICAR detectada","offset":off}));
    }

    // Ejecutable embebido
    let is_exec_ext = ["exe","dll","msi","scr","com","pif","so","dylib","bin","elf","app","sh","bat","cmd","ps1","vbs","js","jar"].contains(&ext.as_str());
    if !is_exec_ext {
        if head.starts_with(b"MZ") || contains_bytes(&head, b"\x7fELF").is_some() {
            threats.push(serde_json::json!({"code":"EMBEDDED_EXEC","detail":"Cabecera de ejecutable embebida","offset":0}));
        }
        let macho = [[0xFE,0xED,0xFA,0xCE],[0xFE,0xED,0xFA,0xCF],[0xCF,0xFA,0xED,0xFE],[0xCA,0xFE,0xBA,0xBE]];
        for sig in macho.iter() { if head.starts_with(sig) { threats.push(serde_json::json!({"code":"EMBEDDED_EXEC","detail":"Cabecera Mach-O embebida","offset":0})); break; } }
    }

    // PDF active content: solo bloquear firmas inequívocas de ejecución externa o JavaScript explícito
    let is_pdf = head.starts_with(b"%PDF-") || ext == "pdf" || ext == "sse";
    if is_pdf {
        let pdf_markers: &[(&[u8], &str)] = &[
            (b"/JavaScript", "JavaScript embebido en PDF"),
            (b"/Launch", "Acción Launch (ejecución externa)"),
        ];
        for (needle, detail) in pdf_markers.iter() {
            if contains_bytes(&head, needle).is_some() || contains_bytes(&tail, needle).is_some() {
                threats.push(serde_json::json!({"code":"PDF_ACTIVE_CONTENT","detail":detail,"marker":String::from_utf8_lossy(needle)}));
            }
        }
    }

    // OOXML macro
    let is_ooxml = ["docx","xlsx","pptx","docm","xlsm","pptm"].contains(&ext.as_str()) || head.starts_with(b"PK\x03\x04");
    if is_ooxml && (contains_bytes_ci(&head, b"vbaProject.bin") || contains_bytes_ci(&tail, b"vbaProject.bin")) {
        threats.push(serde_json::json!({"code":"OFFICE_MACRO","detail":"Contenedor OOXML con macros (vbaProject.bin)","offset":0}));
    }

    // Script patterns in text/script files (evitar falsos positivos cortos como -enc en texto normal)
    let script_exts = ["ps1","bat","cmd","vbs","js","sh","bash","hta","wsf","py","rb","pl"];
    let looks_text = is_text_like(&head);
    if script_exts.contains(&ext.as_str()) || (looks_text && (ext == "txt" || ext == "csv" || ext == "html" || ext == "htm" || ext == "svg" || ext == "xml")) {
        let patterns: &[(&[u8], &str)] = &[
            (b"powershell -", "Invocación PowerShell"),
            (b"cmd.exe /c", "Ejecución cmd.exe"),
            (b"wscript.shell", "WScript.Shell"),
            (b"frombase64string", "Decodificación Base64"),
            (b"invoke-expression", "Invoke-Expression"),
            (b"iex(", "IEX ejecución dinámica"),
            (b"rundll32", "rundll32"),
            (b"reg add", "Modificación de registro"),
            (b"<script", "Script embebido"),
            (b"javascript:", "URI javascript:"),
        ];
        for (needle, detail) in patterns.iter() {
            if contains_bytes_ci(&head, needle) || contains_bytes_ci(&tail, needle) {
                threats.push(serde_json::json!({"code":"SCRIPT_PATTERN","detail":detail,"marker":String::from_utf8_lossy(needle)}));
            }
        }
    }

    // Double extension
    let parts: Vec<&str> = lower_name.split('.').collect();
    let dangerous_exts = ["exe","dll","bat","cmd","ps1","vbs","js","msi","scr","com","pif","jar","sh"];
    if parts.len() >= 3 && dangerous_exts.contains(&parts.last().copied().unwrap_or("")) {
        threats.push(serde_json::json!({"code":"DOUBLE_EXTENSION","detail":"Doble extensión potencialmente engañosa","name":lower_name}));
    }

    // De-dup by code+detail
    let mut seen = std::collections::HashSet::new();
    threats.retain(|t| {
        let k = format!("{}|{}", t.get("code").and_then(|v| v.as_str()).unwrap_or(""), t.get("detail").and_then(|v| v.as_str()).unwrap_or(""));
        seen.insert(k)
    });

    Ok(serde_json::json!({
        "clean": threats.is_empty(),
        "threats": threats,
        "scanned_bytes": head.len() + tail.len(),
        "file_size": len
    }))
}
