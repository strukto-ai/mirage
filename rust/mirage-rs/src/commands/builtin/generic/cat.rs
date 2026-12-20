use memchr::{memchr, memchr2, memchr3};
use serde::Deserialize;

use crate::utils::quote::visible;
use crate::{Stream, StreamError, constants::WORK};

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Config {
    number_lines: bool,
    number_nonblank: bool,
    show_ends: bool,
    squeeze_blank: bool,
    show_tabs: bool,
    show_nonprinting: bool,
}

impl Config {
    /// Number of bytes that can go straight to output before the next
    /// line boundary or display escape.
    fn plain(&self, data: &[u8]) -> usize {
        if self.show_nonprinting {
            data.iter().position(|b| !(32..=126).contains(b))
        } else {
            match (self.show_tabs, self.show_ends) {
                (true, true) => memchr3(b'\n', b'\t', b'\r', data),
                (true, false) => memchr2(b'\n', b'\t', data),
                (false, true) => memchr2(b'\n', b'\r', data),
                (false, false) => memchr(b'\n', data),
            }
        }
        .unwrap_or(data.len())
    }
}

struct Cat {
    config: Config,
    input: Vec<u8>,
    position: usize,
    line: u64,
    start: bool,
    blank: bool,
    cr: bool,
}

pub(crate) fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    Ok(Box::new(Cat {
        config: crate::parse_config(config)?,
        input: Vec::new(),
        position: 0,
        line: 0,
        start: true,
        blank: false,
        cr: false,
    }))
}

impl Cat {
    fn step(&mut self, out: &mut Vec<u8>) {
        let input = std::mem::take(&mut self.input);
        let end = input.len().min(self.position.saturating_add(WORK));
        self.display(&input[self.position..end], out);
        self.input = input;
        self.position = end;
        if end == self.input.len() {
            self.input.clear();
            crate::release_capacity(&mut self.input);
            self.position = 0;
        }
    }

    fn display(&mut self, mut data: &[u8], out: &mut Vec<u8>) {
        while let Some((&byte, rest)) = data.split_first() {
            let run = data;
            data = rest;
            if self.cr {
                out.extend_from_slice(if byte == b'\n' { b"^M" } else { b"\r" });
                self.cr = false;
            }
            if self.start {
                if byte == b'\n' && self.config.squeeze_blank && self.blank {
                    data = &rest[rest.iter().take_while(|&&b| b == b'\n').count()..];
                    continue;
                }
                if (self.config.number_lines && !self.config.number_nonblank)
                    || (self.config.number_nonblank && byte != b'\n')
                {
                    self.line = self.line.saturating_add(1);
                    crate::commands::builtin::utils::integer::decimal(self.line, false, 6, out);
                    out.push(b'\t');
                }
            }
            if byte == b'\n' {
                self.blank = self.start;
                self.start = true;
                if self.config.show_ends {
                    out.push(b'$');
                }
                out.push(byte);
                continue;
            }
            self.start = false;
            self.blank = false;
            if byte == b'\t' {
                out.extend_from_slice(if self.config.show_tabs { b"^I" } else { b"\t" });
            } else if self.config.show_nonprinting && !(32..=126).contains(&byte) {
                visible(byte, out);
            } else if byte == b'\r' && self.config.show_ends {
                self.cr = true;
            } else {
                let end = self.config.plain(rest);
                out.extend_from_slice(&run[..=end]);
                data = &rest[end..];
            }
        }
    }
}

impl Stream for Cat {
    fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        if self.input.is_empty() {
            let (now, later) = input.split_at(input.len().min(WORK));
            self.display(now, out);
            self.input.extend_from_slice(later);
        } else {
            self.input.extend_from_slice(input);
            self.step(out);
        }
        Ok(())
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if self.cr {
            out.push(b'\r');
            self.cr = false;
        }
        Ok(())
    }

    fn busy(&self) -> bool {
        !self.input.is_empty()
    }

    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.step(out);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use crate::run;

    #[test]
    fn display_survives_every_chunk_boundary() {
        let data = b"\n\n\ta\0\x7f\x80\x89\xff\r\n\n\nlast\r";
        for split in 0..=data.len() {
            assert_eq!(
                run("cat", r#"{"number_lines":true,"number_nonblank":true,"show_ends":true,"show_tabs":true,"show_nonprinting":true,"squeeze_blank":true}"#, &[&data[..split], &data[split..]]).0,
                b"$\n     1\t^Ia^@^?M-^@M-^IM-^?^M$\n$\n     2\tlast^M"
            );
            assert_eq!(
                run(
                    "cat",
                    r#"{"show_ends":true}"#,
                    &[&data[..split], &data[split..]]
                )
                .0,
                b"$\n$\n\ta\0\x7f\x80\x89\xff^M$\n$\n$\nlast\r"
            );
        }
    }

    #[test]
    fn runs_stop_at_display_escapes_and_cross_work_windows() {
        let text = vec![b'x'; super::WORK - 1];
        let data = [text.as_slice(), b"\r\n\n\n\n\tb\rc\n"].concat();
        let config =
            r#"{"number_nonblank":true,"show_tabs":true,"show_ends":true,"squeeze_blank":true}"#;
        let expected = [b"     1\t".as_slice(), &text, b"^M$\n$\n     2\t^Ib\rc$\n"].concat();
        for size in [3, super::WORK, data.len()] {
            assert_eq!(
                run("cat", config, &data.chunks(size).collect::<Vec<_>>()).0,
                expected
            );
        }
    }

    #[test]
    fn long_unterminated_input_drains_in_bounded_steps() {
        let mut stream = crate::open("cat", br#"{"show_nonprinting":true}"#).unwrap();
        let mut out = Vec::new();
        stream.feed(&vec![255; super::WORK * 3], &mut out).unwrap();
        assert_eq!(out.len(), super::WORK * 4);
        assert!(stream.busy());
        let mut total = out.len();
        while stream.busy() {
            out.clear();
            stream.drain(&mut out).unwrap();
            assert!(out.len() <= super::WORK * 4);
            total += out.len();
        }
        assert_eq!(total, super::WORK * 12);
    }
}
