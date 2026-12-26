use mirage_rs::{Stream, StreamError};

mod nfs;
mod streams;

fn open_stream(kind: &str, config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    mirage_rs::open(kind, config)
}

/// Open a stream from the args buffer: `kind_len` bytes of kind, then
/// `config_len` bytes of JSON config. Returns 0 on a refusal, whose message
/// `mirage_rs_error(0)` reads.
#[unsafe(no_mangle)]
pub extern "C" fn mirage_rs_open(kind_len: usize, config_len: usize) -> u32 {
    streams::open(
        kind_len,
        config_len,
        open_stream,
        nfs::allocate_stream_handle,
    )
}

#[cfg(test)]
mod tests {
    use super::mirage_rs_open;
    use crate::nfs::{mirage_rs_nfs_open, mirage_rs_nfs_output_len, mirage_rs_nfs_requests};
    use crate::streams::{STATE, mirage_rs_finish, mirage_rs_open_count, mirage_rs_output_len};

    fn open_seq() -> u32 {
        let args = br#"seq{"operands":["1"],"separator":"\n"}"#;
        STATE.with_borrow_mut(|state| state.args = args.to_vec());
        mirage_rs_open(3, args.len() - 3)
    }

    fn open_nfs() -> u32 {
        let config = br#"{"export":"/","generation":1,"port":2049}"#;
        STATE.with_borrow_mut(|state| state.args = config.to_vec());
        mirage_rs_nfs_open(config.len())
    }

    #[test]
    fn open_handles_survive_wraparound() {
        let stream = open_seq();
        assert_eq!(stream, 1);
        assert_eq!(mirage_rs_finish(stream), 0);
        assert_eq!(mirage_rs_output_len(stream), 2);

        let server = open_nfs();
        assert_eq!(server, 2);
        assert_eq!(mirage_rs_nfs_requests(server), 0);
        assert_eq!(mirage_rs_nfs_output_len(server), 2);

        STATE.with_borrow_mut(|state| state.seed_handle_cursor(u32::MAX - 1));
        assert_eq!(open_nfs(), u32::MAX);
        assert_eq!(open_seq(), 3);
        STATE.with_borrow_mut(|state| state.seed_handle_cursor(u32::MAX));
        assert_eq!(open_nfs(), 4);

        assert_eq!(mirage_rs_output_len(stream), 2);
        assert_eq!(mirage_rs_nfs_output_len(server), 2);
        assert_eq!(mirage_rs_open_count(), 2);
    }
}
