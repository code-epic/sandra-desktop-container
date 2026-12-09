# Graph Report - sandra-desktop-container  (2026-12-08)

## Corpus Check
- 131 files · ~182,180 words
- Verdict: corpus is large enough that graph structure adds value.

## Summary
- 1946 nodes · 3755 edges · 128 communities (72 shown, 56 thin omitted)
- Extraction: 91% EXTRACTED · 9% INFERRED · 0% AMBIGUOUS · INFERRED: 326 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Community Hubs (Navigation)
- ChatComponent
- remote.rs
- SecurityComponent
- LoginModalComponent
- AppComponent
- package.json
- with
- InspectorComponent
- options
- bundle
- Plan de Remediación - Sandra Desktop Container
- DashboardComponent
- ConfigComponent
- SecureViewerComponent
- app.component.ts
- config.component.ts
- AppsComponent
- MonitorComponent
- AppStateService
- PerformanceService
- crypto.rs
- sync_service.rs
- remote_control.rs
- .show()
- ConnectionsComponente
- ProyectosComponent
- biometrics.rs
- SecurityService
- security.rs
- gpg.rs
- connections.rs
- Plan Estratégico: Sistema de Comunicados Institucionales SDC
- ProyectosService
- BackgroundTask
- ModalService
- Plan de Implementación: Sistema de Actualizaciones Automatizadas SDC
- cifrado.rs
- UtilsService
- StorageComponent
- security.component.ts
- pdf.rs
- history.rs
- @tauri-apps/plugin-dialog
- SdcService
- ModalComponent
- MailboxMessage
- DbState
- SymmetricHelper<'a>
- secure_download.rs
- SetupWizardComponent
- SidebarComponent
- apps.rs
- types.rs
- MailboxRepository<'a>
- system.rs
- file_upload.rs
- handler_error.rs
- proyectos.service.ts
- convertir_iconos.py
- collect_system_stats()
- bundle_dmg.sh
- storage.rs
- lib.rs
- manager
- Checkpoint 1: PDF Seguro
- Agent Tasks: Mailbox Refactor & Security Reinforcement
- scripts
- Protocolo de Gobernanza y Trazabilidad "Alquimia Invisible" (SDC-AI)
- loader.rs
- app.config.ts
- Sandra Desktop Container (SDC)
- default.json
- find_duplicates.js
- Architecture Protocol
- Design Protocol
- Security Protocol
- Frontend (Angular)
- Auditoría y Revisión: Módulo Mailbox (SDC)
- Capacidades del Contenedor
- WebSocketService
- FuncionalidadJSON
- Freya (Desktop Tauri)
- Governance Protocol (Sandra Server)
- Tarea T5: Implementación de Modo Legado (Low Graphics)
- Tarea T8: Configuración Manual de Rendimiento
- Plan de Sincronización SDC (Arquitectura Unificada en Rust)
- Módulo Mailbox (Buzón de Seguridad) - SDC-Mail
- Estándares de Seguridad y Normativas ISO
- Innovaciones Recientes
- ModuloJSON
- SituacionProyecto
- Análisis de Rendimiento y Optimización para Hardware Legado
- Fundamentos Científicos y Técnicos
- Gestión de Tareas en Segundo Plano y Notificaciones (exec-fnx)
- Módulo de Seguridad y Directorio (Security Component)
- Módulo de Chatbox (SDC-Chat)
- Interfaz (Frontend) - Angular (Standalone Architecture)
- extraer_iconos.sh
- build-dmg.sh
- types.d.ts

## God Nodes (most connected - your core abstractions)
1. `SecurityComponent` - 149 edges
2. `AppComponent` - 123 edges
3. `DbState` - 86 edges
4. `ChatComponent` - 75 edges
5. `SecureViewerComponent` - 54 edges
6. `ProyectosComponent` - 54 edges
7. `SecurityService` - 52 edges
8. `AppStateService` - 49 edges
9. `@angular/core` - 41 edges
10. `ConfigComponent` - 38 edges

## Surprising Connections (you probably didn't know these)
- `Archivos Afectados` --references--> `Tab`  [INFERRED]
  rust/sandra-desktop-container/.agent/checkpoints/1_PDF_Seguro.md → rust/sandra-desktop-container/src/app/core/services/app-state.service.ts
- `Notas Técnicas` --references--> `Tab`  [INFERRED]
  rust/sandra-desktop-container/.agent/checkpoints/1_PDF_Seguro.md → rust/sandra-desktop-container/src/app/core/services/app-state.service.ts
- `1. Responsabilidades` --references--> `SecurityService`  [INFERRED]
  rust/sandra-desktop-container/.agent/skills/architecture/SKILL.md → rust/sandra-desktop-container/src/app/core/services/security.service.ts
- `3. Funciones Clave (Frontend Logic)` --references--> `AppComponent`  [INFERRED]
  rust/sandra-desktop-container/docs/PROJECT_MAP.md → rust/sandra-desktop-container/src/app/app.component.ts
- `Módulo: Sistema & Monitor (`commands/system.rs`, `commands/monitor.rs`)` --references--> `SystemStats`  [INFERRED]
  rust/sandra-desktop-container/docs/PROJECT_MAP.md → rust/sandra-desktop-container/src/app/core/models/telemetry.model.ts

## Import Cycles
- None detected.

## Communities (128 total, 56 thin omitted)

### Community 1 - "remote.rs"
Cohesion: 0.06
Nodes (25): emit_network_log(), NetworkEventDetails, NetworkEventPayload, BYPASS_CLIENTS, get_client(), proxy_bypass_url(), CSRF_SYNC_CLIENTS, get_or_create_csrf_client() (+17 more)

### Community 3 - "LoginModalComponent"
Cohesion: 0.07
Nodes (3): FaceEnrollModalComponent, LoginModalComponent, BiometricsService

### Community 5 - "package.json"
Cohesion: 0.05
Nodes (49): @angular/build, @angular/cli, @angular/compiler, @angular/compiler-cli, @fortawesome/fontawesome-free, pdf-lib, qrcode, @tauri-apps/cli (+41 more)

### Community 6 - "with"
Cohesion: 0.04
Nodes (46): APPLE_CERTIFICATE, APPLE_CERTIFICATE_PASSWORD, APPLE_ID, APPLE_PASSWORD, APPLE_SIGNING_IDENTITY, APPLE_TEAM_ID, GITHUB_TOKEN, GPG_PASSPHRASE (+38 more)

### Community 8 - "options"
Cohesion: 0.05
Nodes (42): build, serve, builder, configurations, defaultConfiguration, options, cli, analytics (+34 more)

### Community 9 - "bundle"
Cohesion: 0.05
Nodes (42): app, macOSPrivateApi, security, windows, withGlobalTauri, build, beforeBuildCommand, beforeDevCommand (+34 more)

### Community 10 - "Plan de Remediación - Sandra Desktop Container"
Cohesion: 0.05
Nodes (39): Angular Frontend - CRITICAL, Código Duplicado - Angular, Código Duplicado - Rust, Dependencias entre Fases, FASE 1: Seguridad Crítica (Backend Rust), FASE 2: Seguridad Crítica (Frontend Angular), FASE 3: Refactorización de Código Duplicado (Rust), FASE 4: Refactorización de Código Duplicado (Angular) (+31 more)

### Community 11 - "DashboardComponent"
Cohesion: 0.06
Nodes (21): 1. Estructura General, 2. Frontend: Navegación y Rutas Virtuales, 3. Funciones Clave (Frontend Logic), 4. Backend: Mapa Detallado de API (Rust Commands), 5. Tipos de Datos (Structs Clave), 6. Glosario de Términos, Componentes Clave (`src/app/components/`), `DesktopApp` (+13 more)

### Community 14 - "app.component.ts"
Cohesion: 0.10
Nodes (16): RFC-4180, @tauri-apps/api, ConnectionStatus, DesktopApp, DiskStats, SystemStats, FileService, UploadProgressEvent (+8 more)

### Community 15 - "config.component.ts"
Cohesion: 0.11
Nodes (20): @angular/common, @angular/forms, EnrollStep, POLICIES_HTML, IAplicacion, IFirmaDigital, IRol, ISandraJwtPayload (+12 more)

### Community 16 - "AppsComponent"
Cohesion: 0.10
Nodes (3): DesktopApp, DesktopAppsService, AppsComponent

### Community 18 - "AppStateService"
Cohesion: 0.16
Nodes (12): @angular/core, @angular/platform-browser, jspdf, jspdf-autotable, rxjs, AppLog, Navbar, AppStateService (+4 more)

### Community 19 - "PerformanceService"
Cohesion: 0.08
Nodes (18): Notas Técnicas, Objetivo, Pasos de Ejecución, Tarea T4: Algoritmo de Evaluación de Hardware, 1. Introducción, 2. Diagnóstico de Hardware Legado (Caso de Estudio), 3. Arquitectura del Motor (T4), 4. Estrategias de Optimización (T5 - T7) (+10 more)

### Community 20 - "crypto.rs"
Cohesion: 0.13
Nodes (9): generate_secure_package(), decrypt_raw(), decrypt_string(), derive_32byte_key(), encrypt_raw(), encrypt_string(), get_key_from_bytes(), PACKAGE_SALT (+1 more)

### Community 21 - "sync_service.rs"
Cohesion: 0.17
Nodes (8): api_get_binary_request(), api_get_raw_request(), api_get_request(), api_post_raw_request(), api_post_request(), api_post_stream_request(), get_auth_headers(), SyncService

### Community 22 - "remote_control.rs"
Cohesion: 0.24
Nodes (16): ClientMessage, execute_system_reboot(), handle_access_msg(), handle_chat_msg(), handle_exec_fnx_msg(), handle_exec_fnx_track_msg(), handle_hsf_msg(), handle_legacy_msg() (+8 more)

### Community 26 - "biometrics.rs"
Cohesion: 0.19
Nodes (18): BIOMETRIC_DEVICE_SALT, BiometricCredentials, BiometricProfile, calculate_chi_square_distance(), calculate_cosine_similarity(), calculate_histogram_intersection(), clear_biometric_vault(), delete_biometric_profile() (+10 more)

### Community 28 - "security.rs"
Cohesion: 0.16
Nodes (15): AuthorizationTicket, create_proxy_route(), delete_authorization_ticket(), delete_proxy_route(), encrypt_device_context(), get_authorization_ticket_by_id(), get_authorization_tickets(), get_proxy_routes() (+7 more)

### Community 29 - "gpg.rs"
Cohesion: 0.12
Nodes (6): decrypt_gpg_symmetric_file_raw(), decrypt_symmetric_stream(), encrypt_gpg_symmetric_raw(), encrypt_symmetric_stream(), SymmetricHelper, test_gpg_encryption()

### Community 30 - "connections.rs"
Cohesion: 0.18
Nodes (11): connect_to_server(), Connection, delete_connection(), disconnect_from_server(), get_connections(), get_or_create_client_id(), get_setup_status(), get_ws_status() (+3 more)

### Community 31 - "Plan Estratégico: Sistema de Comunicados Institucionales SDC"
Cohesion: 0.10
Nodes (19): 1.1 Lo que ya funciona (fortalezas), 1.2 Problemas Identificados (cuellos de botella), 1. Estado Actual y Diagnóstico, 2. Protocolo de Negociación Delta (Cursor Sincronizado), 3. Ciclo de Vida de un Comunicado, 4. Plan de Implementación por Fases, 5. Estructura de Datos Propuesta, 6. Riesgos y Mitigaciones (+11 more)

### Community 33 - "BackgroundTask"
Cohesion: 0.15
Nodes (3): BackgroundProgressComponent, HttpProgressComponent, BackgroundTask

### Community 34 - "ModalService"
Cohesion: 0.18
Nodes (5): GenericModalState, ModalService, QuestionModalState, UpdateService, UpdateStatus

### Community 36 - "Plan de Implementación: Sistema de Actualizaciones Automatizadas SDC"
Cohesion: 0.12
Nodes (16): 1. Infraestructura y Configuración (Tauri Backend), 2. Automatización CI/CD (GitHub Actions), 3. Interfaz de Usuario (Angular Frontend), 4. Detalle Técnico: Proceso de Sincronización y Carga, 5. Arquitectura de Repositorios, Fase A: Verificación (Loading Inicial), Fase B: Descarga (Progress Flow), Fase C: Preparación (Finalización) (+8 more)

### Community 37 - "cifrado.rs"
Cohesion: 0.17
Nodes (5): aplicar_capa_seguridad(), HighSecurity, remover_capa_seguridad(), SecureResponse, Sha256Service

### Community 40 - "security.component.ts"
Cohesion: 0.20
Nodes (8): DataStreamService, ICorreoWorkflow, IHiloRespuesta, IWorkflowStatus, SecurityConfig, SdcConfig, MAIL_TEMPLATES, TemplateData

### Community 42 - "pdf.rs"
Cohesion: 0.15
Nodes (3): prepare_sse_preview(), save_protected_pdf(), SplitSseResponse

### Community 43 - "history.rs"
Cohesion: 0.26
Nodes (9): add_document_history(), ChatHistoryItem, delete_document_group(), delete_document_history(), DocumentHistoryItem, get_chat_history(), get_document_history(), refresh_document_history_signal() (+1 more)

### Community 44 - "@tauri-apps/plugin-dialog"
Cohesion: 0.20
Nodes (5): @tauri-apps/plugin-dialog, @tauri-apps/plugin-fs, @tauri-apps/plugin-dialog@^2.7.1, @tauri-apps/plugin-fs@^2.5.1, DownloadService

### Community 48 - "ModalComponent"
Cohesion: 0.15
Nodes (3): ModalComponent, ModalType, ColumnInfo

### Community 50 - "DbState"
Cohesion: 0.36
Nodes (10): create_mailbox_message(), delete_mailbox_message(), get_mailbox_messages(), ingest_secure_package(), mailbox_download_attachment(), sync_mailbox(), update_mailbox_full(), update_mailbox_full_by_sid() (+2 more)

### Community 52 - "secure_download.rs"
Cohesion: 0.29
Nodes (7): call_api_simple(), descargar_y_procesar_archivo(), emit_progress(), Manifest, ManifestFile, procesar_descarga_segura(), WTypeFile

### Community 58 - "apps.rs"
Cohesion: 0.28
Nodes (10): create_app(), delete_app(), delete_app_repo(), DesktopApp, download_app_repo(), get_all_apps(), open_app_window(), update_app() (+2 more)

### Community 59 - "types.rs"
Cohesion: 0.20
Nodes (6): MailboxRepository, Attachment, ChatHistoryItem, IngestReport, MailboxMessage, SyncResponseItem

### Community 62 - "system.rs"
Cohesion: 0.24
Nodes (6): BuildInfo, DiagnosticReport, DiagnosticStep, export_database(), get_build_info(), run_network_diagnostics()

### Community 63 - "file_upload.rs"
Cohesion: 0.29
Nodes (5): apply_alquimia_seal(), apply_alquimia_seal_bytes(), extract_invisible_seal(), process_and_upload(), verify_file_seal()

### Community 66 - "handler_error.rs"
Cohesion: 0.35
Nodes (8): AppLog, clear_app_logs(), ColumnInfo, DbStats, get_app_logs(), get_db_stats(), get_table_columns(), save_app_log()

### Community 67 - "proyectos.service.ts"
Cohesion: 0.33
Nodes (5): EstadisticasProyecto, FaseProyecto, FiltrosProyecto, SistemaProyectoJSON, SubmoduloJSON

### Community 70 - "collect_system_stats()"
Cohesion: 0.31
Nodes (4): get_hash_preview(), collect_system_stats(), get_system_telemetry(), SystemStats

### Community 72 - "bundle_dmg.sh"
Cohesion: 0.47
Nodes (8): blocks_to_megabytes(), find_mount_dir(), get_size(), hdiutil_detach_retry(), pure_version(), bundle_dmg.sh script, usage(), version()

### Community 74 - "storage.rs"
Cohesion: 0.44
Nodes (5): reset_database(), init_tables(), initialize_db(), recreate_app_logs_table(), seed_db()

### Community 75 - "lib.rs"
Cohesion: 0.57
Nodes (5): ConnectionTask, LoaderReady, run(), UpdatingState, WsStatus

### Community 76 - "manager"
Cohesion: 0.36
Nodes (4): close_splash(), emit_splash_status(), exit_app(), open_devtools()

### Community 77 - "Checkpoint 1: PDF Seguro"
Cohesion: 0.25
Nodes (7): Archivos Afectados, Características Clave:, Checkpoint 1: PDF Seguro, Descripción, Estado al: 2026-02-08 09:42 (Hora SDC), Notas Técnicas, Próximos Pasos (Opcionales / Futuros)

### Community 78 - "Agent Tasks: Mailbox Refactor & Security Reinforcement"
Cohesion: 0.25
Nodes (7): Agent Tasks: Mailbox Refactor & Security Reinforcement, Fase 1: Reestructuración de Módulos (T1), Fase 2: Capa de Persistencia - MailboxRepository (T2), Fase 3: Procesamiento de Sincronización - SyncService (T3), Fase 4: Refuerzo de Seguridad (T5), Fase 5: Integración y Verificación Final (T4 & T6), Fase 6: Unificación de Criptografía (T7)

### Community 79 - "scripts"
Cohesion: 0.25
Nodes (8): scripts, build, build:release, bundle:dmg, ng, start, tauri, watch

### Community 80 - "Protocolo de Gobernanza y Trazabilidad "Alquimia Invisible" (SDC-AI)"
Cohesion: 0.25
Nodes (8): 1. Resumen Ejecutivo, 2. Marco Normativo y Estándares Internacionales, 3. Estrategias de Inyección por Arquitectura de Archivo, 4. Especificaciones de Seguridad (Propiedades de la Capa), 5. Guía de Auditoría Forense Digital, A. Alquimia para Documentos Estructurados (PDF), B. Alquimia Esteganográfica para Texto Plano (CSV, TXT, LOG), Protocolo de Gobernanza y Trazabilidad "Alquimia Invisible" (SDC-AI)

### Community 81 - "loader.rs"
Cohesion: 0.50
Nodes (6): check_updater_github(), get_mac_app_bundle_path(), is_loader_ready(), LoaderProgress, run_hot_update(), start_loader_sequence()

### Community 82 - "app.config.ts"
Cohesion: 0.43
Nodes (4): @angular/router, @angular/router@^20.1.4, appConfig, routes

### Community 83 - "Sandra Desktop Container (SDC)"
Cohesion: 0.29
Nodes (6): Cumplimiento Legal y Hacking Ético, Instalación y Desarrollo, Módulo de Criptografía Unificada (`src-tauri/src/crypto.rs`), Plataforma de Orquestación Segura para Aplicaciones Distribuidas, Sandra Desktop Container (SDC), Visión Técnica y Futuro

### Community 87 - "default.json"
Cohesion: 0.29
Nodes (6): description, identifier, permissions, $schema, webviews, windows

### Community 88 - "find_duplicates.js"
Cohesion: 0.33
Nodes (4): content, fs, functions, lines

### Community 89 - "Architecture Protocol"
Cohesion: 0.33
Nodes (5): 1. Responsabilidades, 2. Desarrollo Angular, 3. Estructura, 4. Map & Sync, Architecture Protocol

### Community 90 - "Design Protocol"
Cohesion: 0.33
Nodes (5): 1. Estética Premium, 2. Color & Dinámica, 3. Componentes, 4. Stack, Design Protocol

### Community 91 - "Security Protocol"
Cohesion: 0.33
Nodes (5): 1. Validación & Sanitización, 2. Comandos Tauri, 3. PDF Governance (Obligatorio), 4. Auditoría, Security Protocol

### Community 92 - "Frontend (Angular)"
Cohesion: 0.33
Nodes (5): Backend (Rust / Tauri), Cambios Realizados, Frontend (Angular), Verificación, Walkthrough: Modal de Progreso en Segundo Plano

### Community 93 - "Auditoría y Revisión: Módulo Mailbox (SDC)"
Cohesion: 0.33
Nodes (5): 1. Análisis de Vulnerabilidades (Seguridad), 2. Optimización y Rendimiento, 3. Plan de Refactorización, 4. Verificación del Flujo (Línea a Línea), Auditoría y Revisión: Módulo Mailbox (SDC)

### Community 94 - "Capacidades del Contenedor"
Cohesion: 0.33
Nodes (6): Beneficios del Ecosistema SDC, Capacidades del Contenedor, Inspector y Depuración en Tiempo Real, Proxy de Resolución Dinámica (SDC Intelligent Proxy), Sistema de Actualizaciones Atómicas y Virtualización de Puente, Telemetría y Monitorización

### Community 98 - "Freya (Desktop Tauri)"
Cohesion: 0.40
Nodes (4): Freya (Desktop Tauri), Skill: freya-desktop, Skill: rtk, Desktop Tauri (spec)

### Community 99 - "Governance Protocol (Sandra Server)"
Cohesion: 0.40
Nodes (4): 1. Información Controlada, 2. Seguridad Post-Entrega, 3. Acceso Premium (Bunker), Governance Protocol (Sandra Server)

### Community 100 - "Tarea T5: Implementación de Modo Legado (Low Graphics)"
Cohesion: 0.40
Nodes (4): Estrategia de Optimización, Objetivo, Resultados Esperados, Tarea T5: Implementación de Modo Legado (Low Graphics)

### Community 101 - "Tarea T8: Configuración Manual de Rendimiento"
Cohesion: 0.40
Nodes (4): Objetivo, Pasos de Ejecución, Resultados Esperados, Tarea T8: Configuración Manual de Rendimiento

### Community 102 - "Plan de Sincronización SDC (Arquitectura Unificada en Rust)"
Cohesion: 0.40
Nodes (4): 1. Objetivos del Sistema, 2. Modelo de Secuencia (Mermaid), 3. Implementación Técnica, Plan de Sincronización SDC (Arquitectura Unificada en Rust)

### Community 103 - "Módulo Mailbox (Buzón de Seguridad) - SDC-Mail"
Cohesion: 0.40
Nodes (5): 1. Arquitectura Técnica (Patrones de Diseño), 2. Optimización de Rendimiento (Industrial-Scale Sync), 3. Certificación Automática de Descarga, 3. Modelo de Seguridad (Military-Grade Cryptography), Módulo Mailbox (Buzón de Seguridad) - SDC-Mail

### Community 104 - "Estándares de Seguridad y Normativas ISO"
Cohesion: 0.40
Nodes (5): 1. Cifrado y Protección de Datos (ISO/IEC 27001), 2. Aislamiento y Control de Módulos (ISO/IEC 27034), 3. Gobernanza y Gestión de TI (COBIT 2019), 4. Ciberseguridad y Resiliencia (ISO/IEC 27032), Estándares de Seguridad y Normativas ISO

### Community 105 - "Innovaciones Recientes"
Cohesion: 0.40
Nodes (5): 1. Orquestación de Despliegue Flexible (`Base Path` Support), 2. Compresión de Documentos de Alto Rendimiento (Zstandard), 3. Experiencia de Usuario Unificada (Dashboard & Apps Sync), 4. Motor de Rendimiento Adaptativo (SDC Performance Engine), Innovaciones Recientes

### Community 109 - "Análisis de Rendimiento y Optimización para Hardware Legado"
Cohesion: 0.50
Nodes (3): Análisis de Rendimiento y Optimización para Hardware Legado, Tareas de Diagnóstico, Tareas de Optimización

### Community 110 - "Fundamentos Científicos y Técnicos"
Cohesion: 0.50
Nodes (4): Criptografía Probabilística (AES-256-GCM), Derivación de Claves de Alta Resistencia (Argon2id), Fundamentos Científicos y Técnicos, Seguridad de Memoria (Deterministic Resource Management)

### Community 111 - "Gestión de Tareas en Segundo Plano y Notificaciones (exec-fnx)"
Cohesion: 0.67
Nodes (3): 1. Arquitectura de Comunicación y Flujo, 2. Componentes del Sistema, Gestión de Tareas en Segundo Plano y Notificaciones (exec-fnx)

### Community 112 - "Módulo de Seguridad y Directorio (Security Component)"
Cohesion: 0.67
Nodes (3): 1. Directorio de Contactos Dinámico, 2. UX de Progreso y Modal de Sincronización Industrial, Módulo de Seguridad y Directorio (Security Component)

### Community 113 - "Módulo de Chatbox (SDC-Chat)"
Cohesion: 0.67
Nodes (3): 1. Gestión de Historial por Sesiones, 2. Integración con el Motor de Seguridad, Módulo de Chatbox (SDC-Chat)

### Community 114 - "Interfaz (Frontend) - Angular (Standalone Architecture)"
Cohesion: 0.67
Nodes (3): (Core) - Rust & Tauri 2.0, Interfaz (Frontend) - Angular (Standalone Architecture), Stack Tecnológico

## Knowledge Gaps
- **7 isolated node(s):** `RFC-4180`, `LOW`, `MEDIUM`, `HIGH`, `Skill: freya-desktop` (+2 more)
  These have ≤1 connection - possible missing edges or undocumented components. (Counts symbols only; 734 node(s) total have ≤1 connection when file, concept and rationale nodes are included.)
- **56 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `SecurityComponent` connect `SecurityComponent` to `ChatComponent`, `.saveDraft()`, `Freya (Desktop Tauri)`, `.ngOnInit()`, `.downloadAttachment()`, `.saveContactsLocal()`, `security.component.ts`, `.loadMessages()`, `DashboardComponent`, `app.component.ts`, `MailboxMessage`, `.loadHistory()`, `.forwardMessage()`, `.loadProxyRoutes()`, `SecurityService`?**
  _High betweenness centrality (0.090) - this node is a cross-community bridge._
- **Are the 2 inferred relationships involving `SecurityComponent` (e.g. with `Sandra Desktop Container (Tauri)` and `Páginas Principales (`src/app/pages/`)`) actually correct?**
  _`SecurityComponent` has 2 INFERRED edges - model-reasoned connections that need verification._
- **What connects `RFC-4180`, `LOW`, `MEDIUM` to the rest of the system?**
  _7 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `ChatComponent` be split into smaller, more focused modules?**
  _Cohesion score 0.05627545353572751 - nodes in this community are weakly interconnected._
- **Why does `AppComponent` connect `AppComponent` to `ChatComponent`, `.handleExecFnxTask()`, `.closeModal()`, `DashboardComponent`, `ConfigComponent`, `.showModal()`, `app.component.ts`, `.setActiveTab()`, `.getCurrentUserLogin()`, `SdcService`, `app.config.ts`, `.showGenericModal()`, `.setGlobalLoading()`, `.show()`, `Frontend (Angular)`?**
  _High betweenness centrality (0.071) - this node is a cross-community bridge._
- **Are the 2 inferred relationships involving `AppComponent` (e.g. with `Frontend (Angular)` and `3. Funciones Clave (Frontend Logic)`) actually correct?**
  _`AppComponent` has 2 INFERRED edges - model-reasoned connections that need verification._
- **Should `remote.rs` be split into smaller, more focused modules?**
  _Cohesion score 0.0647887323943662 - nodes in this community are weakly interconnected._