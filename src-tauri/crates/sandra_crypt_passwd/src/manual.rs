//! Manual de referencia integrado.

/// Manual completo estilo página `man`.
pub const BUILTIN_MANUAL: &str = r#"
================================================================================
SANDRA_CRYPT_PASSWD(1)          Manual del Usuario          SANDRA_CRYPT_PASSWD(1)
================================================================================

NOMBRE
    sandra_crypt_passwd - Generador de claves firmadas sdr_, validador HMAC y
                          bóveda SQLite cifrada (zero-knowledge).

SINOPSIS
    sandra_crypt_passwd [-d RUTA_DB] [COMANDO] [OPCIONES]

DESCRIPCIÓN
    Herramienta criptográfica que genera claves de 32 caracteres con el prefijo
    'sdr_' asociadas a un login, las firma internamente mediante HMAC-SHA256
    para autenticar su origen y las almacena como una agenda cifrada con
    XChaCha20-Poly1305 en una base de datos SQLite autocontenida.

    Si se ejecuta sin subcomandos, solicita la contraseña maestra y abre el
    prompt interactivo seguro (sandra_crypt>).

ESTRUCTURA DE LA CLAVE SDR
    sdr_<24_CHARS_BASE62_ALEATORIOS><8_CHARS_FIRMA_HMAC>  (Total: 36 caracteres)
      * sdr_  : Identificador del ecosistema Sandra (4 bytes).
      * Entropía: 144 bits aleatorios del kernel en Base62 (24 bytes).
      * Firma : Truncamiento Base62 de HMAC-SHA256 derivado de la DEK maestra.

COMANDOS CLI
    init
        Crea una nueva base de datos SQLite con permisos 0600, configura la
        contraseña maestra y muestra la frase de recuperación de 12 palabras.

    generate <LOGIN> [-c CATEGORÍA] [-u HOST] [-n NOTA]
        Genera una clave sdr_, verifica su firma HMAC, la cifra y la guarda en
        la agenda asociada al <LOGIN>.

    save <LOGIN> [-s SECRETO] [-c CATEGORÍA] [-u HOST] [-n NOTA]
        Guarda una clave o secreto privado elegido por el usuario (correo,
        sesión, JWT de otro sistema, hash, etc.) sin generar clave sdr_.
        Si se omite -s, solicita el secreto de forma oculta por consola.

    delete <LOGIN>
        Elimina permanentemente la entrada asociada a <LOGIN> de la agenda
        tras validar la contraseña maestra.

    save-file <NOMBRE> <RUTA_ARCHIVO>
        Cifra un archivo completo (texto, PDF, PEM, etc.) con XChaCha20-Poly1305
        y lo guarda dentro de la bóveda SQLite.

    get-file <NOMBRE> [RUTA_SALIDA]
        Descifra un archivo guardado y lo escribe en disco con permisos 0600
        (si se omite la ruta, usa el nombre de archivo original).

    view-file <NOMBRE>
        Descifra un archivo de texto en memoria y lo muestra estilo bat con
        colores y números de línea, sin escribir nada en disco.

    delete-file <NOMBRE>
        Elimina permanentemente un archivo guardado de la bóveda.

    verify <CLAVE_SDR>
        Valida en tiempo constante si <CLAVE_SDR> fue emitida por esta bóveda.

    get <LOGIN>
        Descifra el registro de <LOGIN>, comprueba su firma y muestra la clave.

    list [-c CATEGORÍA] [-s BÚSQUEDA]
        Lista los logins y huellas públicas sin descifrar las claves privadas.

    export <RUTA_DESTINO>
        Consolida el diario WAL de SQLite y exporta una copia íntegra (0600)
        lista para trasladar a otro servidor o estación de trabajo.

    recover
        Restablece la contraseña maestra usando la frase de recuperación de 12
        palabras (ideal tras migrar la DB a otro equipo o por olvido).

    shell
        Abre el prompt interactivo tras validar la contraseña maestra.

    export-sk [--out RUTA]
        Deriva la sub-llave de firma HMAC (64 hex) y la escribe en un archivo
        con permisos 0600 para configurar validadores externos.

    manual
        Muestra este manual de referencia completo.

COMANDOS DEL PROMPT INTERACTIVO (sandra_crypt>)
    gen <login> [categoria]   Genera, firma y guarda una clave sdr_ en la agenda
    save <login> [categoria]  Guarda un secreto privado propio (solicita oculto)
    save-file <nom> <ruta>    Cifra y guarda un archivo completo (texto, PDF...)
    get-file <nom> [salida]   Descifra un archivo guardado a disco (0600)
    view-file <nom>           Muestra un .txt en memoria estilo bat (sin disco)
    del-file <nom>            Elimina un archivo guardado de la bóveda
    get <login>               Descifra y muestra la clave o secreto del login
    del | delete <login>      Elimina una entrada de la agenda por su login
    verify <clave_sdr>        Verifica autenticidad criptográfica de una clave
    list | ls                 Lista claves y archivos guardados en la bóveda
    help | ?                  Muestra la guía rápida (soporta autocompletado Tab)
    man                       Muestra este manual completo
    exit | quit               Limpia memoria y cierra la sesión

EJEMPLOS
    1. Inicializar bóveda:
       $ sandra_crypt_passwd init

    2. Generar clave sdr_ para un servicio:
       $ sandra_crypt_passwd generate bdt/api_core -c api -u https://api.bdt.gob.ve

    3. Guardar secretos privados propios (sin generar sdr_):
       $ sandra_crypt_passwd save correo_trabajo -c email -n "Cuenta principal"
       $ sandra_crypt_passwd save jwt_externo -c jwt -s "eyJhbGciOi..." -u https://auth.ejemplo.com
       $ sandra_crypt_passwd save sesion_redis -c session
       $ sandra_crypt_passwd save hash_sha256 -c hash

    4. Recuperar una clave o secreto guardado:
       $ sandra_crypt_passwd get jwt_externo

    5. Eliminar una entrada de la agenda:
       $ sandra_crypt_passwd delete sesion_redis

    6. Validar una clave sdr_ recibida:
       $ sandra_crypt_passwd verify sdr_8aK9pL2mX4vQ7wR1zN6bC3tY9fH2jM5p

    7. Exportar la sub-llave de firma para un validador externo:
       $ sandra_crypt_passwd export-sk --out signature/sdr_signing.key

    8. Exportar base de datos a otro equipo:
       $ sandra_crypt_passwd export /tmp/sandra_backup.db

    9. Abrir modo interactivo:
       $ sandra_crypt_passwd
       sandra_crypt> gen api_pagos api
       sandra_crypt> save correo_personal email
       sandra_crypt> get correo_personal
       sandra_crypt> del api_pagos
================================================================================
"#;

/// Imprime el manual completo por stdout.
pub fn print() {
    println!("{BUILTIN_MANUAL}");
}
