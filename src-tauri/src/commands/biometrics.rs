use crate::crypto::{decrypt_string, encrypt_string};
use crate::storage::DbState;
use base64::{engine::general_purpose, Engine as _};
use mac_address::get_mac_address;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Manager, State};

const BIOMETRIC_DEVICE_SALT: &str = "SANDRA_BIOMETRIC_VAULT_KEY_V1";

#[derive(Debug, Serialize, Deserialize)]
pub struct BiometricProfile {
    pub user_login: String,
    pub connection_id: Option<i64>,
    pub connection_hash: Option<String>,
    pub ip_address: Option<String>,
    pub port: Option<i64>,
    pub is_face_enabled: bool,
    pub template_version: u32,
    pub clean_photo_path: Option<String>,
    pub clean_photo_base64: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct BiometricCredentials {
    pub username: String,
    pub password: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct FaceTemplateData {
    pub vectors: Vec<Vec<f64>>,
    pub version: u32,
}

fn get_device_vault_key() -> String {
    let mac = match get_mac_address() {
        Ok(Some(mac)) => mac.to_string(),
        _ => "SANDRA_DEFAULT_DEVICE_ID".to_string(),
    };
    format!("{}_{}", BIOMETRIC_DEVICE_SALT, mac)
}

fn get_face_storage_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let app_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let faces_dir = app_dir.join("biometrics").join("faces");
    fs::create_dir_all(&faces_dir).map_err(|e| format!("Error creando carpeta biométrica: {}", e))?;
    Ok(faces_dir)
}

/// Guarda o actualiza el perfil biométrico facial asociado a una conexión específica y las credenciales cifradas en el Búnker SQLite
#[tauri::command]
pub async fn save_biometric_vault(
    app: AppHandle,
    state: State<'_, DbState>,
    user_login: String,
    password: String,
    face_template: String,
    clean_photo_base64: String,
    connection_id: Option<i64>,
    connection_hash: Option<String>,
    ip_address: Option<String>,
    port: Option<i64>,
) -> Result<BiometricProfile, String> {
    let trimmed_user = user_login.trim().to_string();
    if trimmed_user.is_empty() {
        return Err("El nombre de usuario no puede estar vacío".into());
    }
    if password.is_empty() {
        return Err("La contraseña no puede estar vacía".into());
    }
    if face_template.trim().is_empty() {
        return Err("La plantilla biométrica facial es requerida".into());
    }

    // 1. Guardar la foto limpia principal en disco
    let faces_dir = get_face_storage_dir(&app)?;
    let safe_filename = trimmed_user
        .chars()
        .map(|c| if c.is_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .collect::<String>();
    
    let suffix = match connection_id {
        Some(cid) => format!("_conn_{}", cid),
        None => "".to_string(),
    };
    let photo_path = faces_dir.join(format!("{}{}_clean.jpg", safe_filename, suffix));

    let clean_b64 = clean_photo_base64
        .trim_start_matches("data:image/jpeg;base64,")
        .trim_start_matches("data:image/png;base64,")
        .trim();

    if !clean_b64.is_empty() {
        let photo_bytes = general_purpose::STANDARD
            .decode(clean_b64)
            .map_err(|e| format!("Error decodificando foto base64: {}", e))?;
        fs::write(&photo_path, photo_bytes)
            .map_err(|e| format!("Error guardando archivo de foto limpia: {}", e))?;
    }

    let photo_path_str = photo_path.to_string_lossy().to_string();

    // 2. Cifrar credenciales con AES-256-GCM y clave del dispositivo
    let vault_key = get_device_vault_key();
    let credentials_payload = serde_json::to_string(&BiometricCredentials {
        username: trimmed_user.clone(),
        password,
    })
    .map_err(|e| format!("Error serializando credenciales: {}", e))?;

    let encrypted_credentials = encrypt_string(&credentials_payload, &vault_key)
        .map_err(|e| format!("Error cifrando credenciales para el búnker: {}", e))?;

    // 3. Guardar en SQLite (Asociado a la conexión específica)
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    
    // Si ya existe registro para este usuario en esta conexión, eliminar previo para sobreescribir limpiamente
    if let Some(cid) = connection_id {
        let _ = conn.execute(
            "DELETE FROM biometric_vault WHERE user_login = ?1 AND connection_id = ?2",
            rusqlite::params![trimmed_user, cid],
        );
    } else {
        let _ = conn.execute(
            "DELETE FROM biometric_vault WHERE user_login = ?1 AND connection_id IS NULL",
            rusqlite::params![trimmed_user],
        );
    }

    conn.execute(
        "INSERT INTO biometric_vault (user_login, connection_id, connection_hash, ip_address, port, is_face_enabled, face_template, clean_photo_path, encrypted_credentials, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7, ?8, CURRENT_TIMESTAMP)",
        rusqlite::params![
            trimmed_user,
            connection_id,
            connection_hash,
            ip_address,
            port,
            face_template,
            photo_path_str,
            encrypted_credentials
        ],
    )
    .map_err(|e| format!("Error en base de datos al guardar búnker: {}", e))?;

    let parsed_version = serde_json::from_str::<FaceTemplateData>(&face_template)
        .map(|d| d.version)
        .unwrap_or(1);

    Ok(BiometricProfile {
        user_login: trimmed_user,
        connection_id,
        connection_hash,
        ip_address,
        port,
        is_face_enabled: true,
        template_version: parsed_version,
        clean_photo_path: Some(photo_path_str),
        clean_photo_base64: if !clean_b64.is_empty() {
            Some(format!("data:image/jpeg;base64,{}", clean_b64))
        } else {
            None
        },
        created_at: chrono::Utc::now().to_rfc3339(),
        updated_at: chrono::Utc::now().to_rfc3339(),
    })
}

/// Obtiene el estado y perfil biométrico de un usuario para una conexión específica
#[tauri::command]
pub async fn get_biometric_profile(
    state: State<'_, DbState>,
    user_login: String,
    connection_id: Option<i64>,
    connection_hash: Option<String>,
) -> Result<Option<BiometricProfile>, String> {
    let trimmed_user = user_login.trim().to_string();
    let conn = state.0.lock().map_err(|e| e.to_string())?;

    // Buscar primero coincidencia exacta con connection_id / connection_hash, y hacer fallback al perfil del usuario más reciente
    let mut row_opt: Option<(String, Option<i64>, Option<String>, Option<String>, Option<i64>, bool, Option<String>, String, String, String)> = None;

    if let Some(cid) = connection_id {
        row_opt = conn
            .query_row(
                "SELECT user_login, connection_id, connection_hash, ip_address, port, is_face_enabled, clean_photo_path, created_at, updated_at, face_template
                 FROM biometric_vault WHERE LOWER(user_login) = LOWER(?1) AND connection_id = ?2 LIMIT 1",
                rusqlite::params![trimmed_user, cid],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1).unwrap_or(None),
                        row.get(2).unwrap_or(None),
                        row.get(3).unwrap_or(None),
                        row.get(4).unwrap_or(None),
                        row.get(5)?,
                        row.get(6).unwrap_or(None),
                        row.get(7).unwrap_or_default(),
                        row.get(8).unwrap_or_default(),
                        row.get(9).unwrap_or_default(),
                    ))
                },
            )
            .ok();
    }

    if row_opt.is_none() {
        if let Some(ref chash) = connection_hash {
            row_opt = conn
                .query_row(
                    "SELECT user_login, connection_id, connection_hash, ip_address, port, is_face_enabled, clean_photo_path, created_at, updated_at, face_template
                     FROM biometric_vault WHERE LOWER(user_login) = LOWER(?1) AND connection_hash = ?2 LIMIT 1",
                    rusqlite::params![trimmed_user, chash],
                    |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1).unwrap_or(None),
                            row.get(2).unwrap_or(None),
                            row.get(3).unwrap_or(None),
                            row.get(4).unwrap_or(None),
                            row.get(5)?,
                            row.get(6).unwrap_or(None),
                            row.get(7).unwrap_or_default(),
                            row.get(8).unwrap_or_default(),
                            row.get(9).unwrap_or_default(),
                        ))
                    },
                )
                .ok();
        }
    }

    if row_opt.is_none() {
        row_opt = conn
            .query_row(
                "SELECT user_login, connection_id, connection_hash, ip_address, port, is_face_enabled, clean_photo_path, created_at, updated_at, face_template
                 FROM biometric_vault WHERE LOWER(user_login) = LOWER(?1) ORDER BY updated_at DESC LIMIT 1",
                rusqlite::params![trimmed_user],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1).unwrap_or(None),
                        row.get(2).unwrap_or(None),
                        row.get(3).unwrap_or(None),
                        row.get(4).unwrap_or(None),
                        row.get(5)?,
                        row.get(6).unwrap_or(None),
                        row.get(7).unwrap_or_default(),
                        row.get(8).unwrap_or_default(),
                        row.get(9).unwrap_or_default(),
                    ))
                },
            )
            .ok();
    }

    if let Some((u_login, c_id, c_hash, ip, p, is_enabled, photo_path, created_at, updated_at, tmpl_json)) = row_opt {
        let mut photo_b64 = None;
        if let Some(ref path_str) = photo_path {
            if let Ok(bytes) = fs::read(path_str) {
                photo_b64 = Some(format!(
                    "data:image/jpeg;base64,{}",
                    general_purpose::STANDARD.encode(bytes)
                ));
            }
        }
        let template_version = serde_json::from_str::<FaceTemplateData>(&tmpl_json)
            .map(|d| d.version)
            .unwrap_or(1);

        Ok(Some(BiometricProfile {
            user_login: u_login,
            connection_id: c_id,
            connection_hash: c_hash,
            ip_address: ip,
            port: p,
            is_face_enabled: is_enabled,
            template_version,
            clean_photo_path: photo_path,
            clean_photo_base64: photo_b64,
            created_at,
            updated_at,
        }))
    } else {
        Ok(None)
    }
}

/// Compara dos vectores o colecciones de descriptores biométricos mediante similitud coseno
fn calculate_cosine_similarity(v1: &[f64], v2: &[f64]) -> f64 {
    if v1.len() != v2.len() || v1.is_empty() {
        return 0.0;
    }
    let mut dot_product = 0.0;
    let mut norm_a = 0.0;
    let mut norm_b = 0.0;

    for i in 0..v1.len() {
        dot_product += v1[i] * v2[i];
        norm_a += v1[i] * v1[i];
        norm_b += v2[i] * v2[i];
    }

    if norm_a == 0.0 || norm_b == 0.0 {
        return 0.0;
    }

    dot_product / (norm_a.sqrt() * norm_b.sqrt())
}

/// Calcula la distancia Chi-Cuadrado (χ²) entre dos histogramas LBP normalizados
fn calculate_chi_square_distance(h1: &[f64], h2: &[f64]) -> f64 {
    if h1.len() != h2.len() || h1.is_empty() {
        return 1.0;
    }
    let mut chi_sq = 0.0;
    const EPSILON: f64 = 1e-7;

    for i in 0..h1.len() {
        let sum = h1[i] + h2[i];
        if sum > EPSILON {
            let diff = h1[i] - h2[i];
            chi_sq += (diff * diff) / (sum + EPSILON);
        }
    }

    0.5 * chi_sq
}

/// Calcula la intersección de histogramas espaciales normalizados
fn calculate_histogram_intersection(h1: &[f64], h2: &[f64]) -> f64 {
    if h1.len() != h2.len() || h1.is_empty() {
        return 0.0;
    }
    let mut intersection = 0.0;
    for i in 0..h1.len() {
        intersection += h1[i].min(h2[i]);
    }
    intersection
}

/// Evalúa la similitud biométrica entre la muestra y el patrón registrado
/// Retorna (score_similitud [0.0..1.0], distancia_o_error, es_valido)
fn evaluate_biometric_match(stored_vec: &[f64], probe_vec: &[f64]) -> (f64, f64, bool) {
    if stored_vec.is_empty() || probe_vec.is_empty() || stored_vec.len() != probe_vec.len() {
        return (0.0, 1.0, false);
    }

    // 1. Embeddings de Red Neuronal Profunda (128 dimensiones de @vladmandic/face-api FaceRecognitionNet / dlib ResNet-34)
    // IMPORTANTE: Estos embeddings NO están centrados en cero, por lo que la similitud coseno entre
    // personas distintas suele superar 0.80–0.88. Solo la distancia Euclidiana es discriminativa.
    if stored_vec.len() == 128 {
        if stored_vec.iter().any(|x| !x.is_finite()) || probe_vec.iter().any(|x| !x.is_finite()) {
            return (0.0, 1.0, false);
        }

        let mut sum_sq = 0.0;
        for i in 0..128 {
            let diff = stored_vec[i] - probe_vec[i];
            sum_sq += diff * diff;
        }
        let distance = sum_sq.sqrt();

        // En dlib ResNet-34 (FaceRecognitionNet):
        // - Misma persona (frontal/leve giro): distancia 0.18..0.41
        // - Personas distintas: distancia >= 0.52..0.95
        // Umbral estricto de seguridad: <= 0.43
        let confidence = (1.0 - (distance / 0.80)).clamp(0.0, 1.0);
        let is_valid = distance <= 0.43;

        return (confidence, distance, is_valid);
    }

    // Vector moderno de alta precisión: 944 LBP + 128 HOG + 16 Estructural = 1088 dimensiones
    if stored_vec.len() >= 1072 {
        let lbp_len = 944; // 16 celdas x 59 bins
        let hog_len = 128; // 16 celdas x 8 bins

        let stored_lbp = &stored_vec[0..lbp_len];
        let probe_lbp = &probe_vec[0..lbp_len];

        let stored_hog = &stored_vec[lbp_len..lbp_len + hog_len];
        let probe_hog = &probe_vec[lbp_len..lbp_len + hog_len];

        // 1. Distancia Chi-Cuadrado LBP sobre 16 celdas
        // Para 16 celdas normalizadas, la chi-cuadrado acumulada típica para el mismo rostro es 0.05..0.22
        // 1. Distancia Chi-Cuadrado LBP sobre 16 celdas
        // Con normalización Retinex, para el mismo rostro chi_sq_avg es 0.04..0.10.
        // Para personas distintas es >= 0.16..0.35+
        let chi_sq_total = calculate_chi_square_distance(stored_lbp, probe_lbp);
        let chi_sq_avg = chi_sq_total / 16.0;

        // 2. Intersección de histogramas (máximo 16.0 para 16 celdas)
        let intersection = calculate_histogram_intersection(stored_lbp, probe_lbp);
        let norm_intersection = (intersection / 16.0).clamp(0.0, 1.0);

        // 3. Similitud Coseno de gradientes HOG
        let hog_cosine = calculate_cosine_similarity(stored_hog, probe_hog).max(0.0);

        // 4. Proporciones geométricas y medias estructurales (12 medias zonales + 4 ratios geométricos)
        let mut struct_sim = 1.0;
        if stored_vec.len() >= lbp_len + hog_len + 16 {
            let stored_struct = &stored_vec[lbp_len + hog_len..lbp_len + hog_len + 16];
            let probe_struct = &probe_vec[lbp_len + hog_len..lbp_len + hog_len + 16];
            let mut diff_sum = 0.0;
            for i in 0..16 {
                diff_sum += (stored_struct[i] - probe_struct[i]).abs();
            }
            let avg_diff = diff_sum / 16.0;
            struct_sim = (1.0 - avg_diff * 3.5).clamp(0.0, 1.0);
        }

        // Puntuación ponderada de confianza biométrica
        // Mapeo estricto de chi-cuadrado a confianza: 0.0 -> 1.0, 0.11 -> 0.50, >= 0.22 -> 0.0
        let chi_confidence = (1.0 - (chi_sq_avg / 0.22)).clamp(0.0, 1.0);

        let final_score = (0.35 * chi_confidence)
            + (0.30 * norm_intersection)
            + (0.15 * hog_cosine)
            + (0.20 * struct_sim);

        // Criterio de autenticación biométrica de alta seguridad:
        // Exige concordancia anatómica y baja chi-cuadrado para prevenir falsos positivos.
        // Mismo usuario: final_score >= 0.75, chi_sq_avg <= 0.12, norm_intersection >= 0.80, struct_sim >= 0.70
        // Impostores / otras personas: final_score <= 0.68, chi_sq_avg >= 0.16 (RECHAZADOS)
        let is_valid = final_score >= 0.72 && chi_sq_avg <= 0.12 && norm_intersection >= 0.80 && struct_sim >= 0.70;

        (final_score, chi_sq_avg, is_valid)
    } else {
        // Fallback para vectores legados con similitud coseno estricta
        let cosine = calculate_cosine_similarity(stored_vec, probe_vec);
        (cosine, 0.0, cosine >= 0.88)
    }
}

/// Verifica el rostro comparando con los datos almacenados en SQLite y desbloquea el búnker
#[tauri::command]
pub async fn verify_and_unlock_vault(
    state: State<'_, DbState>,
    user_login: String,
    probe_template: String,
    connection_id: Option<i64>,
) -> Result<BiometricCredentials, String> {
    let trimmed_user = user_login.trim().to_string();
    let conn = state.0.lock().map_err(|e| e.to_string())?;

    // Intentar primero coincidencia exacta con connection_id, y si no existe (perfil global o reconexión), fallback por user_login
    let mut record_opt: Option<(bool, String, String)> = None;

    if let Some(cid) = connection_id {
        record_opt = conn
            .query_row(
                "SELECT is_face_enabled, face_template, encrypted_credentials
                 FROM biometric_vault WHERE LOWER(user_login) = LOWER(?1) AND connection_id = ?2 LIMIT 1",
                rusqlite::params![trimmed_user, cid],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .ok();
    }

    if record_opt.is_none() {
        record_opt = conn
            .query_row(
                "SELECT is_face_enabled, face_template, encrypted_credentials
                 FROM biometric_vault WHERE LOWER(user_login) = LOWER(?1) AND is_face_enabled = 1
                 ORDER BY updated_at DESC LIMIT 1",
                rusqlite::params![trimmed_user],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .ok();
    }

    let (is_enabled, stored_template_json, encrypted_creds) = match record_opt {
        Some(rec) => rec,
        None => return Err("No existe un perfil biométrico registrado para esta conexión".into()),
    };

    if !is_enabled {
        return Err("El reconocimiento facial está deshabilitado para esta conexión".into());
    }

    // 1. Parsear datos biométricos
    let stored_data: FaceTemplateData = serde_json::from_str(&stored_template_json)
        .map_err(|_| "Formato de plantilla biométrica almacenada inválido".to_string())?;

    let probe_data: FaceTemplateData = serde_json::from_str(&probe_template)
        .map_err(|_| "Formato de muestra facial actual inválido".to_string())?;

    // 2. Comparación biométrica estricta
    let mut max_similarity = 0.0;
    let mut best_match_valid = false;

    let valid_stored_128: Vec<&Vec<f64>> = stored_data
        .vectors
        .iter()
        .filter(|v| v.len() == 128 && v.iter().all(|x| x.is_finite()))
        .collect();
    let valid_probe_128: Vec<&Vec<f64>> = probe_data
        .vectors
        .iter()
        .filter(|v| v.len() == 128 && v.iter().all(|x| x.is_finite()))
        .collect();

    if !valid_stored_128.is_empty() && !valid_probe_128.is_empty() {
        // Para v2, el índice 0 era un centroide L2-normalizado legado; usar los vectores individuales reales
        let individual_stored: &[&Vec<f64>] = if stored_data.version == 2 && valid_stored_128.len() > 1 {
            &valid_stored_128[1..]
        } else if stored_data.version >= 3 && valid_stored_128.len() > 1 {
            &valid_stored_128[1..]
        } else {
            &valid_stored_128[..]
        };

        // Calcular centroide aritmético (sin re-normalización L2) en el espacio nativo de FaceRecognitionNet
        let mut centroid = vec![0.0; 128];
        for v in individual_stored {
            for i in 0..128 {
                centroid[i] += v[i];
            }
        }
        let n = individual_stored.len() as f64;
        for i in 0..128 {
            centroid[i] /= n;
        }

        for probe_vec in &valid_probe_128 {
            let (centroid_score, centroid_dist, _) = evaluate_biometric_match(&centroid, probe_vec);
            if centroid_score > max_similarity {
                max_similarity = centroid_score;
            }

            let mut min_ind_dist = f64::MAX;
            let mut sum_ind_dist = 0.0;
            for stored_vec in individual_stored {
                let (score, dist, _) = evaluate_biometric_match(stored_vec, probe_vec);
                if score > max_similarity {
                    max_similarity = score;
                }
                if dist < min_ind_dist {
                    min_ind_dist = dist;
                }
                sum_ind_dist += dist;
            }
            let mean_ind_dist = sum_ind_dist / individual_stored.len() as f64;

            // Exigir consenso simultáneo entre centroide, distancia mínima y distancia promedio
            let passed = if stored_data.version >= 3 {
                centroid_dist <= 0.43 && min_ind_dist <= 0.45 && mean_ind_dist <= 0.47
            } else {
                centroid_dist <= 0.42 && min_ind_dist <= 0.42 && mean_ind_dist <= 0.47
            };

            if passed {
                best_match_valid = true;
                break;
            }
        }
    } else {
        // Fallback para plantillas heredadas (LBP/HOG 1088-D u otras dimensiones)
        for stored_vec in &stored_data.vectors {
            for probe_vec in &probe_data.vectors {
                let (score, _chi_sq, is_valid) = evaluate_biometric_match(stored_vec, probe_vec);
                if score > max_similarity {
                    max_similarity = score;
                }
                if is_valid {
                    best_match_valid = true;
                }
            }
        }
    }

    if !best_match_valid {
        return Err(format!(
            "Rostro no coincide con el perfil registrado (Confianza: {:.1}%, requerido: >= 72.4%)",
            max_similarity * 100.0
        ));
    }

    // 3. Desbloquear búnker descifrando credenciales
    let vault_key = get_device_vault_key();
    let decrypted_json = decrypt_string(&encrypted_creds, &vault_key)
        .map_err(|e| format!("Error al descifrar el búnker de seguridad: {}", e))?;

    let credentials: BiometricCredentials = serde_json::from_str(&decrypted_json)
        .map_err(|e| format!("Error al interpretar credenciales descifradas: {}", e))?;

    Ok(credentials)
}

/// Activa o desactiva el reconocimiento facial para un usuario en una conexión
#[tauri::command]
pub async fn toggle_biometric_enabled(
    state: State<'_, DbState>,
    user_login: String,
    enabled: bool,
    connection_id: Option<i64>,
) -> Result<bool, String> {
    let trimmed_user = user_login.trim().to_string();
    let conn = state.0.lock().map_err(|e| e.to_string())?;

    let mut rows_affected = if let Some(cid) = connection_id {
        conn.execute(
            "UPDATE biometric_vault SET is_face_enabled = ?1, updated_at = CURRENT_TIMESTAMP WHERE LOWER(user_login) = LOWER(?2) AND connection_id = ?3",
            rusqlite::params![enabled, trimmed_user, cid],
        )
        .map_err(|e| e.to_string())?
    } else {
        0
    };

    if rows_affected == 0 {
        rows_affected = conn
            .execute(
                "UPDATE biometric_vault SET is_face_enabled = ?1, updated_at = CURRENT_TIMESTAMP WHERE LOWER(user_login) = LOWER(?2)",
                rusqlite::params![enabled, trimmed_user],
            )
            .map_err(|e| e.to_string())?;
    }

    if rows_affected == 0 {
        return Err("No se encontró el perfil biométrico especificado".into());
    }

    Ok(enabled)
}

/// Elimina el perfil biométrico y la foto limpia en disco
#[tauri::command]
pub async fn delete_biometric_profile(
    _app: AppHandle,
    state: State<'_, DbState>,
    user_login: String,
    connection_id: Option<i64>,
) -> Result<bool, String> {
    let trimmed_user = user_login.trim().to_string();
    let conn = state.0.lock().map_err(|e| e.to_string())?;

    let photo_path: Option<String> = if let Some(cid) = connection_id {
        conn.query_row(
            "SELECT clean_photo_path FROM biometric_vault WHERE LOWER(user_login) = LOWER(?1) AND connection_id = ?2",
            rusqlite::params![trimmed_user, cid],
            |row| row.get(0),
        )
        .ok()
        .flatten()
        .or_else(|| {
            conn.query_row(
                "SELECT clean_photo_path FROM biometric_vault WHERE LOWER(user_login) = LOWER(?1) ORDER BY updated_at DESC LIMIT 1",
                rusqlite::params![trimmed_user],
                |row| row.get(0),
            )
            .unwrap_or(None)
        })
    } else {
        conn.query_row(
            "SELECT clean_photo_path FROM biometric_vault WHERE LOWER(user_login) = LOWER(?1) ORDER BY updated_at DESC LIMIT 1",
            rusqlite::params![trimmed_user],
            |row| row.get(0),
        )
        .unwrap_or(None)
    };

    let deleted = if let Some(cid) = connection_id {
        conn.execute(
            "DELETE FROM biometric_vault WHERE LOWER(user_login) = LOWER(?1) AND connection_id = ?2",
            rusqlite::params![trimmed_user, cid],
        )
        .map_err(|e| e.to_string())?
    } else {
        0
    };

    if deleted == 0 {
        conn.execute(
            "DELETE FROM biometric_vault WHERE LOWER(user_login) = LOWER(?1)",
            rusqlite::params![trimmed_user],
        )
        .map_err(|e| e.to_string())?;
    }

    // Borrar foto si existe
    if let Some(path_str) = photo_path {
        let _ = fs::remove_file(path_str);
    }

    Ok(true)
}

/// Retorna la lista de todos los perfiles biométricos registrados localmente
#[tauri::command]
pub async fn get_all_biometric_profiles(
    state: State<'_, DbState>,
) -> Result<Vec<BiometricProfile>, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;

    let mut stmt = conn
        .prepare(
            "SELECT user_login, connection_id, connection_hash, ip_address, port, is_face_enabled, clean_photo_path, created_at, updated_at, face_template
             FROM biometric_vault ORDER BY updated_at DESC",
        )
        .map_err(|e| e.to_string())?;

    let rows = stmt
        .query_map([], |row| {
            let u_login: String = row.get(0)?;
            let c_id: Option<i64> = row.get(1).unwrap_or(None);
            let c_hash: Option<String> = row.get(2).unwrap_or(None);
            let ip: Option<String> = row.get(3).unwrap_or(None);
            let p: Option<i64> = row.get(4).unwrap_or(None);
            let is_enabled: bool = row.get(5)?;
            let photo_path: Option<String> = row.get(6).unwrap_or(None);
            let created_at: String = row.get(7).unwrap_or_default();
            let updated_at: String = row.get(8).unwrap_or_default();
            let tmpl_json: String = row.get(9).unwrap_or_default();
            let template_version = serde_json::from_str::<FaceTemplateData>(&tmpl_json)
                .map(|d| d.version)
                .unwrap_or(1);

            Ok(BiometricProfile {
                user_login: u_login,
                connection_id: c_id,
                connection_hash: c_hash,
                ip_address: ip,
                port: p,
                is_face_enabled: is_enabled,
                template_version,
                clean_photo_path: photo_path,
                clean_photo_base64: None,
                created_at,
                updated_at,
            })
        })
        .map_err(|e| e.to_string())?;

    let mut list = Vec::new();
    for r in rows {
        if let Ok(profile) = r {
            list.push(profile);
        }
    }

    Ok(list)
}

/// Retorna la foto limpia en base64 para sincronización con el servidor
#[tauri::command]
pub async fn get_biometric_clean_photo(
    state: State<'_, DbState>,
    user_login: String,
    connection_id: Option<i64>,
) -> Result<Option<String>, String> {
    let trimmed_user = user_login.trim().to_string();
    let conn = state.0.lock().map_err(|e| e.to_string())?;

    let photo_path: Option<String> = if let Some(cid) = connection_id {
        conn.query_row(
            "SELECT clean_photo_path FROM biometric_vault WHERE LOWER(user_login) = LOWER(?1) AND connection_id = ?2",
            rusqlite::params![trimmed_user, cid],
            |row| row.get(0),
        )
        .ok()
        .flatten()
        .or_else(|| {
            conn.query_row(
                "SELECT clean_photo_path FROM biometric_vault WHERE LOWER(user_login) = LOWER(?1) ORDER BY updated_at DESC LIMIT 1",
                rusqlite::params![trimmed_user],
                |row| row.get(0),
            )
            .unwrap_or(None)
        })
    } else {
        conn.query_row(
            "SELECT clean_photo_path FROM biometric_vault WHERE LOWER(user_login) = LOWER(?1) ORDER BY updated_at DESC LIMIT 1",
            rusqlite::params![trimmed_user],
            |row| row.get(0),
        )
        .unwrap_or(None)
    };

    if let Some(path_str) = photo_path {
        if let Ok(bytes) = fs::read(path_str) {
            return Ok(Some(format!(
                "data:image/jpeg;base64,{}",
                general_purpose::STANDARD.encode(bytes)
            )));
        }
    }

    Ok(None)
}

/// Migra una plantilla biométrica heredada (v1/v2) a v3 conservando credenciales cifradas y foto limpia
#[tauri::command]
pub async fn migrate_biometric_template(
    state: State<'_, DbState>,
    user_login: String,
    face_template: String,
    connection_id: Option<i64>,
) -> Result<bool, String> {
    let trimmed_user = user_login.trim().to_string();
    let parsed: FaceTemplateData = serde_json::from_str(&face_template)
        .map_err(|_| "Plantilla biométrica inválida para migración".to_string())?;

    if parsed.version < 3 || parsed.vectors.iter().all(|v| v.len() != 128) {
        return Err("La plantilla de migración debe ser v3 con descriptores 128-D válidos".into());
    }

    let conn = state.0.lock().map_err(|e| e.to_string())?;
    let mut updated = if let Some(cid) = connection_id {
        conn.execute(
            "UPDATE biometric_vault SET face_template = ?1, updated_at = CURRENT_TIMESTAMP WHERE LOWER(user_login) = LOWER(?2) AND connection_id = ?3",
            rusqlite::params![face_template, trimmed_user, cid],
        )
        .map_err(|e| e.to_string())?
    } else {
        0
    };

    if updated == 0 {
        updated = conn
            .execute(
                "UPDATE biometric_vault SET face_template = ?1, updated_at = CURRENT_TIMESTAMP WHERE LOWER(user_login) = LOWER(?2)",
                rusqlite::params![face_template, trimmed_user],
            )
            .map_err(|e| e.to_string())?;
    }

    Ok(updated > 0)
}

/// Limpia por completo la tabla de búnker biométrico en SQLite
#[tauri::command]
pub async fn clear_biometric_vault(
    state: State<'_, DbState>,
) -> Result<bool, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM biometric_vault", [])
        .map_err(|e| e.to_string())?;
    Ok(true)
}

