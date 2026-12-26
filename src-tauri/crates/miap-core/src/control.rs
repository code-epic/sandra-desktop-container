use crate::{MiapError, Result};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ControlVerb {
    Hello,
    Ok,
    Rekey,
    Rotate,
    Bye,
    Err,
    Ping,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct ControlCodec {
    crash_alias: bool,
}

impl ControlCodec {
    pub fn with_crash_alias(crash_alias: bool) -> Self {
        Self { crash_alias }
    }

    pub fn encode(&self, verb: ControlVerb) -> &'static str {
        match verb {
            ControlVerb::Hello if self.crash_alias => "CRASH",
            ControlVerb::Hello => "HELLO",
            ControlVerb::Ok => "OK",
            ControlVerb::Rekey => "REKEY",
            ControlVerb::Rotate => "ROTATE",
            ControlVerb::Bye => "BYE",
            ControlVerb::Err => "ERR",
            ControlVerb::Ping => "PING",
        }
    }

    /// Codifica una trama de texto completa sin salto de línea.
    pub fn encode_line(&self, verb: ControlVerb, args: &[&str]) -> Result<String> {
        let mut line = format!("MIAP/1.0 {}", self.encode(verb));
        for arg in args {
            if arg.is_empty() || arg.chars().any(|ch| ch.is_whitespace() || ch == '\0') {
                return Err(MiapError::InvalidControl("argumento inválido".into()));
            }
            line.push(' ');
            line.push_str(arg);
        }
        if line.len() > 64 * 1024 {
            return Err(MiapError::InvalidControl("línea demasiado larga".into()));
        }
        Ok(line)
    }

    /// Decodifica una trama de texto y normaliza CRASH como HELLO.
    pub fn parse_line(&self, input: &str) -> Result<(ControlVerb, Vec<String>)> {
        if input.is_empty() || input.len() > 64 * 1024 {
            return Err(MiapError::InvalidControl("longitud".into()));
        }
        let line = input.strip_suffix("\r\n").unwrap_or(input);
        let line = line.strip_suffix('\n').unwrap_or(line);
        let mut fields = line.split_whitespace();
        if fields.next() != Some("MIAP/1.0") {
            return Err(MiapError::InvalidControl("protocolo".into()));
        }
        let verb = self.parse(
            fields
                .next()
                .ok_or_else(|| MiapError::InvalidControl("verbo ausente".into()))?,
        )?;
        Ok((verb, fields.map(str::to_owned).collect()))
    }

    pub fn parse(&self, input: &str) -> Result<ControlVerb> {
        match input {
            "HELLO" | "CRASH" => Ok(ControlVerb::Hello),
            "OK" => Ok(ControlVerb::Ok),
            "REKEY" => Ok(ControlVerb::Rekey),
            "ROTATE" => Ok(ControlVerb::Rotate),
            "BYE" => Ok(ControlVerb::Bye),
            "ERR" => Ok(ControlVerb::Err),
            "PING" => Ok(ControlVerb::Ping),
            _ => Err(MiapError::InvalidControl(input.to_owned())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crash_solo_sustituye_hello_y_normaliza() {
        let normal = ControlCodec::default();
        let alias = ControlCodec::with_crash_alias(true);
        assert_eq!(normal.encode(ControlVerb::Hello), "HELLO");
        assert_eq!(alias.encode(ControlVerb::Hello), "CRASH");
        assert_eq!(alias.parse("CRASH").unwrap(), ControlVerb::Hello);
        assert_eq!(normal.parse("CRASH").unwrap(), ControlVerb::Hello);

        for verb in [
            ControlVerb::Ok,
            ControlVerb::Rekey,
            ControlVerb::Rotate,
            ControlVerb::Bye,
            ControlVerb::Err,
            ControlVerb::Ping,
        ] {
            assert_eq!(normal.encode(verb), alias.encode(verb));
            assert_eq!(alias.parse(alias.encode(verb)).unwrap(), verb);
        }
        assert!(normal.parse("hello").is_err());
        assert!(normal.parse("HELLO trailing").is_err());

        let line = alias
            .encode_line(ControlVerb::Hello, &["sid", "eph", "sig", "kid-01"])
            .unwrap();
        assert_eq!(line, "MIAP/1.0 CRASH sid eph sig kid-01");
        let (verb, args) = normal.parse_line(&line).unwrap();
        assert_eq!(verb, ControlVerb::Hello);
        assert_eq!(args, ["sid", "eph", "sig", "kid-01"]);
        assert!(normal.parse_line("MIAP/1.0").is_err());
        assert!(alias
            .encode_line(ControlVerb::Hello, &["dos args"])
            .is_err());
    }
}
