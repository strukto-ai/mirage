use sha2::{Digest, Sha256};

use super::tests::layout;
use super::*;
use crate::io::memory::within;

/// The bytes a pinned line's file holds: a 31-bit linear congruential
/// sequence's, half of them taken from the opcodes the branch converters
/// look for; the sequence's alone, which no coder shrinks; or the lines
/// `seq 1 N` writes.
#[derive(Clone, Copy, Debug)]
enum Data {
    Opcodes(usize),
    Noise(usize),
    Seq(u32),
}

const OPCODES: [u8; 16] = [
    0xE8, 0xE9, 0x00, 0xFF, 0xEB, 0xF0, 0xF8, 0x94, 0x90, 0x48, 0x4B, 0x40, 0x7F, 0xEF, 0x17, 0x97,
];

impl Data {
    fn bytes(self) -> Vec<u8> {
        let (count, opcodes) = match self {
            Self::Opcodes(count) => (count, true),
            Self::Noise(count) => (count, false),
            Self::Seq(last) => {
                let lines: String = (1..=last).map(|number| format!("{number}\n")).collect();
                return lines.into_bytes();
            }
        };
        let mut x: u64 = 12345;
        (0..count)
            .map(|_| {
                x = (x * 1_103_515_245 + 12345) & 0x7fff_ffff;
                if !opcodes {
                    (x >> 16) as u8
                } else if (x >> 20) & 1 == 1 {
                    OPCODES[((x >> 16) & 15) as usize]
                } else {
                    (x >> 8) as u8
                }
            })
            .collect()
    }
}

/// The words of a command line as a shell splits them, single quotes
/// keeping a word's blanks.
fn words(options: &str) -> Vec<String> {
    let mut words = vec![String::new()];
    let mut quoted = false;
    for character in options.chars() {
        match character {
            '\'' => quoted = !quoted,
            ' ' if !quoted => words.push(String::new()),
            _ => words.last_mut().expect("a word").push(character),
        }
    }
    words.retain(|word| !word.is_empty());
    words
}

/// The container and the options tape an xz command line asks for.
fn command(options: &str) -> (Container, Vec<(String, Vec<u8>)>) {
    let (mut check, mut threaded, mut format) = (Check::Crc64, true, "xz".to_owned());
    let mut tape = Vec::new();
    let mut words = words(options).into_iter();
    while let Some(word) = words.next() {
        match word.as_str() {
            "-T1" => threaded = false,
            "-F" => format = words.next().expect("a format"),
            "-C" => {
                check = match words.next().expect("a check").as_str() {
                    "none" => Check::None,
                    "crc32" => Check::Crc32,
                    "sha256" => Check::Sha256,
                    _ => Check::Crc64,
                };
            }
            "-e" => tape.push(("extreme".to_owned(), Vec::new())),
            _ => match word.strip_prefix("--") {
                Some(option) => {
                    let (name, value) = option.split_once('=').unwrap_or((option, ""));
                    tape.push((name.replace('-', "_"), value.as_bytes().to_vec()));
                }
                None => tape.push(("preset".to_owned(), word.as_bytes()[1..].to_vec())),
            },
        }
    }
    let container = match format.as_str() {
        "raw" => Container::Raw,
        "lzma" => Container::Lzma,
        _ => Container::Xz { check, threaded },
    };
    (container, tape)
}

fn chain(options: &str) -> (Container, Settled) {
    let (container, tape) = command(options);
    let settled = settle(&tape, layout(container), true).expect("a chain xz takes");
    (container, settled)
}

/// What xz writes for `input`, fed `width` bytes a call, and the line it
/// refuses the file with.
fn coded(options: &str, input: &[u8], width: usize) -> (Vec<u8>, Option<String>) {
    let (container, settled) = chain(options);
    let encoder = Encoder::new(&settled, container).unwrap();
    let (out, failure) = tests::encode(encoder, input, width);
    (out, failure.map(|failure| failure.reasons.join("\n")))
}

/// What xz -d makes of `packed` under the same options.
fn decoded(options: &str, packed: &[u8]) -> (Vec<u8>, Option<String>) {
    let (container, settled) = chain(options);
    let accept = match container {
        Container::Raw => Accept::raw(&settled),
        Container::Lzma => Accept::Lzma,
        Container::Xz { .. } => Accept::Xz,
    };
    let mut decoder = Decoder::new(accept, false, tests::CONCATENATED);
    let (out, failure, _) = tests::run(&mut decoder, packed, 1 << 16);
    (out, failure.map(|failure| failure.reasons.join("\n")))
}

fn sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Each line's data, options and the SHA-256 of what xz 5.8.1 wrote for
/// them on the pinned image.
const PINNED: &[(Data, &str, &str)] = &[
    (
        Data::Opcodes(300000),
        "--lzma2=dict=64KiB",
        "05dee1622f9e50f2a9863f87455d9fa51f0a4439ca4e9a2e9e23ccbd934294d7",
    ),
    (
        Data::Opcodes(300000),
        "--x86 --lzma2=dict=64KiB",
        "7450d6d923f3750213459527d0f26198e8b4d3ef3356e823b335c1c37d9f7710",
    ),
    (
        Data::Opcodes(300000),
        "-T1 --x86 --lzma2=dict=64KiB",
        "a4d0e3ae5744b0481a7d5003d324957bb0388cd822754670c1b2df23ceb6389d",
    ),
    (
        Data::Opcodes(300000),
        "--powerpc --lzma2=dict=64KiB",
        "0234aeac54196619e25ad2b80e60a4a3bd11c7453295a71ae41b071683ad09c5",
    ),
    (
        Data::Opcodes(300000),
        "-T1 --powerpc --lzma2=dict=64KiB",
        "44d44985396f1a10b792a3b795d714191c5f50c2666988dd0ada79a8d95fb962",
    ),
    (
        Data::Opcodes(300000),
        "--ia64 --lzma2=dict=64KiB",
        "0e5f977d0c657b1b8ef539e87138dd12ef130645a9afa3ae14931c53e4c19e16",
    ),
    (
        Data::Opcodes(300000),
        "-T1 --ia64 --lzma2=dict=64KiB",
        "2177354d84942187d96f84b5f5dda3aaf2b858f1833dc2c7b7dd2568b0ee86ec",
    ),
    (
        Data::Opcodes(300000),
        "--arm --lzma2=dict=64KiB",
        "6f80840a70258dc5ed0236b8150c81b23a526f428e833e965bc137b953b014fd",
    ),
    (
        Data::Opcodes(300000),
        "-T1 --arm --lzma2=dict=64KiB",
        "7ea5e9b14f20d54c8d2c7f08e8a4ecee4e102d59766ae3e29897f9452a224604",
    ),
    (
        Data::Opcodes(300000),
        "--armthumb --lzma2=dict=64KiB",
        "9453d09528d0982a2d70a46cc4316e3553ffd1c1215fec80649848eb054cecc6",
    ),
    (
        Data::Opcodes(300000),
        "-T1 --armthumb --lzma2=dict=64KiB",
        "2249191a4fe526c85247b2bba94976527ff10206221d5443b987bd322131bb66",
    ),
    (
        Data::Opcodes(300000),
        "--sparc --lzma2=dict=64KiB",
        "dd3fc5cae7b218cdd3a60e95a27d7317c4cd2b34600d3960977e41b211624c3f",
    ),
    (
        Data::Opcodes(300000),
        "-T1 --sparc --lzma2=dict=64KiB",
        "60b4206502d0e11eda19ffe25daf0737a19b738e8ecc9fb63fb0b42cafc12769",
    ),
    (
        Data::Opcodes(300000),
        "--arm64 --lzma2=dict=64KiB",
        "92f1116e568e8ec7a0d705653cfdb31b631ead6e899523bc293a8f35fd6b53df",
    ),
    (
        Data::Opcodes(300000),
        "-T1 --arm64 --lzma2=dict=64KiB",
        "c9892da5c4b9eca6d5c29099996361408d626f8f21bb2638efd98f349f607d06",
    ),
    (
        Data::Opcodes(300000),
        "--riscv --lzma2=dict=64KiB",
        "ea27db67df7f4641f74c71ef9ed7cb73d16610ddc849eef77099cf1ff79029c5",
    ),
    (
        Data::Opcodes(300000),
        "-T1 --riscv --lzma2=dict=64KiB",
        "3f53115f0e828d2f038e1941edb4fc710bec23d025d377b1e7e197648754d340",
    ),
    (
        Data::Opcodes(300000),
        "--x86=start=1 --lzma2=dict=64KiB",
        "ebd85329dcf5a19229c00fb87d52419f20e3f558e8fd8444af839436a105fda2",
    ),
    (
        Data::Opcodes(300000),
        "--x86=start=4096 --lzma2=dict=64KiB",
        "b7ccf79f01f7d575ce9cb7e634360cfa9dfb0dcf2aae0395192236f9edf8a4f6",
    ),
    (
        Data::Opcodes(300000),
        "--x86=start=4294967295 --lzma2=dict=64KiB",
        "0ee06a32e1f2511617f3d06ef487219923e1e75c387dcfbd3d81fb2a92b8c5b6",
    ),
    (
        Data::Opcodes(300000),
        "--powerpc=start=4 --lzma2=dict=64KiB",
        "01a047e00ae24b1f92626e657d3c84560d75924f2899830ca54ad8b656104252",
    ),
    (
        Data::Opcodes(300000),
        "--ia64=start=16 --lzma2=dict=64KiB",
        "5be78780637005d3030f436aa5aa7d3b4a49ac8c3cce267534fa2656759d8585",
    ),
    (
        Data::Opcodes(300000),
        "--ia64=start=4294967280 --lzma2=dict=64KiB",
        "74ef15b882a2295cbd641771c446d69428a1c80993ee320737af95106fd0873b",
    ),
    (
        Data::Opcodes(300000),
        "--arm=start=8 --lzma2=dict=64KiB",
        "35249cb870474c735edf4f0157873d2142309a2209857719e86faacdd134820f",
    ),
    (
        Data::Opcodes(300000),
        "--armthumb=start=2 --lzma2=dict=64KiB",
        "ca7fb5bcacd2ad96d4401d63fee8235fad78299cd736fe9e93d8a672fef16853",
    ),
    (
        Data::Opcodes(300000),
        "--sparc=start=4 --lzma2=dict=64KiB",
        "173a22621f50df59245cd3a27edbf8f254aa99723b5a6bb8cd74340d3a5a77b0",
    ),
    (
        Data::Opcodes(300000),
        "--arm64=start=4096 --lzma2=dict=64KiB",
        "cb1ff5691199be2fafe588379092132cebddb5df8b96c59230e8620d92ba3536",
    ),
    (
        Data::Opcodes(300000),
        "--arm64=start=4294967292 --lzma2=dict=64KiB",
        "c73454b5ec0102d3ccbf1326701f7cba49940b1fdbf28ee496cabc939f7d8207",
    ),
    (
        Data::Opcodes(300000),
        "--riscv=start=2 --lzma2=dict=64KiB",
        "26769acc2cb087ef87f0741851c4262265bdf45a17a7c04b449907c3166dc583",
    ),
    (
        Data::Opcodes(300000),
        "--riscv=start=4294967294 --lzma2=dict=64KiB",
        "108bbe190d87fbd974840f5e894642d0a2f54d127620bf802f131d78d2f9b491",
    ),
    (
        Data::Opcodes(300000),
        "--delta=dist=1 --lzma2=dict=64KiB",
        "539de319bc739b31d320d350729e1678786b30d492107155dd29a69b86a8df01",
    ),
    (
        Data::Opcodes(300000),
        "--delta=dist=2 --lzma2=dict=64KiB",
        "81fa67885ca502e50a77b208898d345a4c6e0d67f74a82129ec32605ee845adf",
    ),
    (
        Data::Opcodes(300000),
        "--delta=dist=3 --lzma2=dict=64KiB",
        "3640074f1030c2704e5bdd4a9d86e51b1513d76412aa7a72601ec807fb305544",
    ),
    (
        Data::Opcodes(300000),
        "--delta=dist=7 --lzma2=dict=64KiB",
        "a7b05251daa1803a9e71467a2b67f71b692884b7e717865bda38f897649fa90e",
    ),
    (
        Data::Opcodes(300000),
        "--delta=dist=255 --lzma2=dict=64KiB",
        "7d34e260bd7926a04996f780fffdd9fa104207b6c5aaacc441d5269712f18641",
    ),
    (
        Data::Opcodes(300000),
        "--delta=dist=256 --lzma2=dict=64KiB",
        "735ebab4b9e5a4d117dcf65373f6d20d0b8bc0c133b914458563053b9ef2c06b",
    ),
    (
        Data::Opcodes(300000),
        "--x86 --delta=dist=4 --lzma2=dict=64KiB",
        "a3de31f3fd83df2aa2d41b839eb199d803a23793e2d3621ed8f35b88589fa3c0",
    ),
    (
        Data::Opcodes(300000),
        "--delta=dist=4 --x86 --lzma2=dict=64KiB",
        "cbbc2505fe92e654c11da3c3e947618d35f4f70b778da817b60a39019bf959ef",
    ),
    (
        Data::Opcodes(300000),
        "--arm --armthumb --arm64 --lzma2=dict=64KiB",
        "b749b0054b939999d40a4e50f90b10c994ff13bc5a19d9afae8ad04fcbb407d5",
    ),
    (
        Data::Opcodes(300000),
        "--powerpc --ia64 --sparc --lzma2=dict=64KiB",
        "a03c6bfeb09fe3ba44f0c6492c03c65f1328ae576929cd4f181eb1fae48cf4df",
    ),
    (
        Data::Opcodes(300000),
        "--riscv --delta --x86 --lzma2=dict=64KiB",
        "b16d6047faccd61ab0fc11752c0d6b271dbb1fa797d274b0721b92a7d8baa7aa",
    ),
    (
        Data::Opcodes(300000),
        "--x86 --x86 --x86 --lzma2=dict=64KiB",
        "5bc122af00e89237416f29d8bfa864c558a96b8f4a1278ef115b64e38025d526",
    ),
    (
        Data::Opcodes(300000),
        "-F raw --x86 --lzma2=dict=64KiB",
        "b8f425bdc0b111533eb401297c4b3bb2fb299b80e66934fd417ebe03928c4764",
    ),
    (
        Data::Opcodes(300000),
        "-F raw --riscv --delta=dist=2 --lzma1=dict=64KiB",
        "75e646c86f2fe6e7eb96d1e11dea39f4eec5a24c5a9e911219f2dae8f106f98f",
    ),
    (
        Data::Opcodes(300000),
        "-F raw --arm64 --lzma1=dict=64KiB,lc=0,lp=2,pb=1",
        "d2ff9971be835b6c8b6d79ed32963ad37d9147a3e278bba228fe36e6ecd16dd9",
    ),
    (
        Data::Opcodes(300000),
        "-C sha256 --x86 --lzma2=dict=64KiB",
        "cc695fa595e05635d0935219e1d8c057d743db0b3acfaa0fc0d6767f5188f0ee",
    ),
    (
        Data::Opcodes(300000),
        "-C none --delta --lzma2=dict=64KiB",
        "2645032aaeed679c832e6f8dcba6bb6b5debc172e8dfb47eb1cc1d03e17174ad",
    ),
    (
        Data::Opcodes(2500000),
        "--x86 --delta=dist=2 --lzma2=dict=64KiB",
        "983df7fb41d19754d8b66f1a409d2ee87f2d90df7b915c765a6890b9f82ec58d",
    ),
    (
        Data::Opcodes(2500000),
        "-T1 --x86 --lzma2=dict=64KiB",
        "91ed990042c0e09742a53d2867a520409dbb931cd1540a694be2fced0ec479f4",
    ),
    (
        Data::Opcodes(2500000),
        "-T1 --riscv --lzma2=dict=64KiB",
        "e6c4b41e5a7e99cd8574d0f00eb608e3901f32fe21204993a845c28c90c60860",
    ),
    (
        Data::Noise(1200000),
        "--arm64 --delta --riscv --lzma2=dict=64KiB",
        "c4522c161f4be29a8b55bd099e589a12f154b4d00e543db83e8e8b28ebe71a22",
    ),
    (
        Data::Noise(1200000),
        "-T1 --x86 --lzma2=dict=64KiB",
        "36238c66df0a0ba3b83f0972eca695a15049b070890c7088ed4bb6b415d37162",
    ),
    (
        Data::Opcodes(0),
        "--x86 --arm64 --riscv --lzma2=dict=64KiB",
        "0040f94d11d0039505328a90b2ff48968db873e9e7967307631bf40ef5679275",
    ),
    (
        Data::Opcodes(0),
        "-F raw --ia64 --armthumb --delta=dist=3 --lzma1=dict=64KiB",
        "535caa8a8e2f23f5609bffd99aad5f22f29b22d0dc6fcbf343c71ede35c28c72",
    ),
    (
        Data::Opcodes(1),
        "--x86 --arm64 --riscv --lzma2=dict=64KiB",
        "4c1f5261c42c5d27a1ae42f5db5f133c7e9c3f60be3d743c3aa645b1aa3a51fa",
    ),
    (
        Data::Opcodes(1),
        "-F raw --ia64 --armthumb --delta=dist=3 --lzma1=dict=64KiB",
        "c2376afc8202e2f1fa0c31c1c68c8a7d3b5b394a37b75398ea1a99af45138030",
    ),
    (
        Data::Opcodes(3),
        "--x86 --arm64 --riscv --lzma2=dict=64KiB",
        "1d49d0db00f72c84e9f7f1eb19f2b749f9d2f2bc4b72de3368c8953f806ad4ee",
    ),
    (
        Data::Opcodes(3),
        "-F raw --ia64 --armthumb --delta=dist=3 --lzma1=dict=64KiB",
        "564aaf8e3896ecefd858b6eefb61a7e6f5e2d31a1b0d7b8ac67b75245ccc9e18",
    ),
    (
        Data::Opcodes(4),
        "--x86 --arm64 --riscv --lzma2=dict=64KiB",
        "8bbd329560060b87f21afb49fac07cd374b919cfb4f46c692ecb355ea9411248",
    ),
    (
        Data::Opcodes(4),
        "-F raw --ia64 --armthumb --delta=dist=3 --lzma1=dict=64KiB",
        "a666d1dc61a56a1eeeb3fb79ac586f9d870c7af750d721b39f6d8ceba5bee844",
    ),
    (
        Data::Opcodes(5),
        "--x86 --arm64 --riscv --lzma2=dict=64KiB",
        "fbf87c068ce6f47dc807fe72259acf2eec3798ad5dae1b3920e9b04da56cb0d0",
    ),
    (
        Data::Opcodes(5),
        "-F raw --ia64 --armthumb --delta=dist=3 --lzma1=dict=64KiB",
        "9f2dacb13fc250c5653e2ac80de044f3832d400aa52d4cc6e726db6b127ebadc",
    ),
    (
        Data::Opcodes(7),
        "--x86 --arm64 --riscv --lzma2=dict=64KiB",
        "079c809cf432c43996f9e7da6be164d47cb31914681cefad638f0c09cfb8fc47",
    ),
    (
        Data::Opcodes(7),
        "-F raw --ia64 --armthumb --delta=dist=3 --lzma1=dict=64KiB",
        "323906755805315bd70735e5be72678418c00295ff983f8278fc71109e216d00",
    ),
    (
        Data::Opcodes(8),
        "--x86 --arm64 --riscv --lzma2=dict=64KiB",
        "56c8353964a2c39df85e2717bb907266d1ca8150960f27f9ccd8aa42ff8d42e9",
    ),
    (
        Data::Opcodes(8),
        "-F raw --ia64 --armthumb --delta=dist=3 --lzma1=dict=64KiB",
        "991dbbfc22b01f4ba40a51e6bf51f1b453624a6ff8b3e60bf15307e552a93f63",
    ),
    (
        Data::Opcodes(15),
        "--x86 --arm64 --riscv --lzma2=dict=64KiB",
        "56cda1a461920c64bb83b1abf0f1040e4f7bc2bf5eb78dc21024bcba038b0b66",
    ),
    (
        Data::Opcodes(15),
        "-F raw --ia64 --armthumb --delta=dist=3 --lzma1=dict=64KiB",
        "cd9a7c1d44e5d031a831d29445003b3781cb28e2290598a6872d4993f0b41536",
    ),
    (
        Data::Opcodes(16),
        "--x86 --arm64 --riscv --lzma2=dict=64KiB",
        "8b9d30a323579523bf46588bed5e37fc1fafe3853740f12e8ceea44ba6caba07",
    ),
    (
        Data::Opcodes(16),
        "-F raw --ia64 --armthumb --delta=dist=3 --lzma1=dict=64KiB",
        "54c8d2dd5f691993c43e3585c47d10048406c74a696ab31f3a931ec46759c938",
    ),
    (
        Data::Opcodes(17),
        "--x86 --arm64 --riscv --lzma2=dict=64KiB",
        "56af6229802dc601b5eb2dcd443afe569759361dc698d9267b2bb8b2999bfc5e",
    ),
    (
        Data::Opcodes(17),
        "-F raw --ia64 --armthumb --delta=dist=3 --lzma1=dict=64KiB",
        "42f609313e72b9b8a2f9a6319298969b924539070ef9ffe069c74ac4a7272799",
    ),
    (
        Data::Seq(20000),
        "--block-size=30000",
        "5426b568f991ce0c52cac34059380780c126e1c67134ee4935dbd9093d3b65b9",
    ),
    (
        Data::Seq(20000),
        "-T1 --block-size=30000",
        "80927b27041b612813ed055e28aa806a885dd3e5ce4f6aa57bfc5e32e3aff638",
    ),
    (
        Data::Seq(20000),
        "--block-size=30k",
        "7622a87e82f28637d55a514d5a167263f047b841848d2fbe4e976470f962e22d",
    ),
    (
        Data::Seq(20000),
        "--block-size=30720",
        "7622a87e82f28637d55a514d5a167263f047b841848d2fbe4e976470f962e22d",
    ),
    (
        Data::Seq(20000),
        "-T1 --block-size=108894",
        "daf3fb7267043b98c9a4e1bac2c7735966df00b107f1d9baae31702d4a99c6a3",
    ),
    (
        Data::Seq(20000),
        "-T1 --block-size=108895",
        "daf3fb7267043b98c9a4e1bac2c7735966df00b107f1d9baae31702d4a99c6a3",
    ),
    (
        Data::Seq(20000),
        "-T1 --block-size=max",
        "daf3fb7267043b98c9a4e1bac2c7735966df00b107f1d9baae31702d4a99c6a3",
    ),
    (
        Data::Seq(20000),
        "--block-size=4GiB",
        "9d0a8fa826db45726dbe111d57998fdf8bad6bd6fe7f92b9cb9cd01c7427cf11",
    ),
    (
        Data::Seq(20000),
        "-F lzma --block-size=30000",
        "44d242b9ad0b7d2896ad226c59bb60d5b82d069650b46e4c5e4d81b6f8ced9f5",
    ),
    (
        Data::Seq(20000),
        "-F raw --lzma2 --block-size=30000",
        "d5dbd6a474eeba15db0550cfafe06ffb8d07c02face0e1114f0d3752c93badfd",
    ),
    (
        Data::Seq(20000),
        "--block-list=30000",
        "5426b568f991ce0c52cac34059380780c126e1c67134ee4935dbd9093d3b65b9",
    ),
    (
        Data::Seq(20000),
        "-T1 --block-list=30000",
        "80927b27041b612813ed055e28aa806a885dd3e5ce4f6aa57bfc5e32e3aff638",
    ),
    (
        Data::Seq(20000),
        "--block-list=10000,20000,30000",
        "6ab3d5b17684de6ac07cd859e0c1326f269a8b4ee99f4c981757fcc468f2dad5",
    ),
    (
        Data::Seq(20000),
        "-T1 --block-list=10000,20000,30000",
        "532208f37f4d73e95a46f71f8abbc5b8803de526053c27eb7646cfa6eea855c3",
    ),
    (
        Data::Seq(20000),
        "--block-list=10000,20000,0",
        "d03d9ae3ef962cca7d34790c8a88c08df73dda8540814c7dfd4ceccab45d6da1",
    ),
    (
        Data::Seq(20000),
        "-T1 --block-list=10000,20000,0",
        "4f1808178b9382849d18845493a1a850d8f852442deb60decccdcb217cdc1584",
    ),
    (
        Data::Seq(20000),
        "--block-list=50000,58894",
        "5835d8d4ef0a7489629c0e26274ff4b9c9c4562a6950a20d76542ac8fcbfdc46",
    ),
    (
        Data::Seq(20000),
        "-T1 --block-list=50000,58894",
        "8f3f6055328df8985c8ea377678224d2d035806691413db0c0ee6e594a106be9",
    ),
    (
        Data::Seq(20000),
        "--block-list=max",
        "9d0a8fa826db45726dbe111d57998fdf8bad6bd6fe7f92b9cb9cd01c7427cf11",
    ),
    (
        Data::Seq(20000),
        "--block-list=0:1000",
        "f04ce7a0beeb2f00ba69232133f78ecaddd26d31327c0f6b3446e42f35b06ecf",
    ),
    (
        Data::Seq(20000),
        "--block-list=1000",
        "f04ce7a0beeb2f00ba69232133f78ecaddd26d31327c0f6b3446e42f35b06ecf",
    ),
    (
        Data::Seq(20000),
        "--filters1='delta lzma2:dict=64KiB' --filters2='lzma2:preset=0' --block-list='1:30000,2:30000,40000'",
        "e832dd53d6533ee4d213328339cdccbcf5d87d68d9f97526b3dd55bda57bf33b",
    ),
    (
        Data::Seq(20000),
        "-T1 --filters1='delta lzma2:dict=64KiB' --filters2='lzma2:preset=0' --block-list='1:30000,2:30000,40000'",
        "da66b79acdee9aebaba585d05cf9603ada2c50d054a38fee929417ef15fd9168",
    ),
    (
        Data::Seq(20000),
        "--block-list='1:30000,,0:0' --filters1='delta lzma2:dict=64KiB'",
        "d1c863337a2dbea577444591c26dd7fabf02dd829f850f9d0fd3f072674d0d6e",
    ),
    (
        Data::Seq(20000),
        "--filters1='delta lzma2:dict=64KiB' --block-list='1:30000,,0:0'",
        "d1c863337a2dbea577444591c26dd7fabf02dd829f850f9d0fd3f072674d0d6e",
    ),
    (
        Data::Seq(20000),
        "--block-list=25000,5000 --block-size=10000",
        "f941bf6b2b9e1bfad8520c617326452d2afdec7d416a32da9492e072fb9b3457",
    ),
    (
        Data::Seq(20000),
        "-T1 --block-list=25000,5000 --block-size=10000",
        "a763061ce199a6d9419ee3958309f21b9f1135028e1844093992a316db5d5f2a",
    ),
    (
        Data::Seq(200000),
        "--filters1='lzma2:dict=64KiB' --filters2='lzma2:dict=1MiB' --block-list='1:400000,2:400000'",
        "5f1a0eca19e2a6ad6e9af1484f398f596f6628a71fe7745cce479ae89d8b81f4",
    ),
    (
        Data::Seq(200000),
        "--filters1='lzma2:dict=64KiB' --filters2='lzma2:dict=1MiB' --block-list='1:400000,2:0'",
        "bfe87c560301c4a6ad945e545465062b9f8a0aa8287f21423d40e057678dc01d",
    ),
    (
        Data::Seq(200000),
        "--block-size=400000 --filters1='lzma2:dict=64KiB' --block-list='1:1000000'",
        "cdcca7f613a6cc4e1ee96f23817892aeb2e059d45bddef03769e4518bc646c80",
    ),
];

#[test]
fn a_chain_writes_what_xz_writes_and_reads_back() {
    for &(data, options, expected) in PINNED {
        let input = data.bytes();
        let (packed, refusal) = coded(options, &input, 16384);
        assert_eq!(refusal, None, "{data:?} {options}");
        assert_eq!(sha256(&packed), expected, "{data:?} {options}");
        assert_eq!(
            decoded(options, &packed),
            (input, None),
            "{data:?} {options}"
        );
    }
}

#[test]
fn what_a_chain_writes_does_not_turn_on_how_it_is_fed() {
    let input = Data::Opcodes(70000).bytes();
    for options in [
        "--x86 --arm64 --riscv --lzma2=dict=64KiB",
        "-T1 --ia64 --armthumb --delta=dist=3 --lzma2=dict=64KiB",
        "-F raw --powerpc --sparc --arm --lzma1=dict=64KiB",
    ] {
        let whole = coded(options, &input, 16384);
        assert_eq!(whole.1, None, "{options}");
        for width in [1, 3, 5, 16, 4097] {
            assert_eq!(coded(options, &input, width), whole, "{options} by {width}");
        }
    }
}

#[test]
fn a_start_its_converter_refuses_ends_the_file_where_xz_ends_it() {
    let header = &b"\xfd7zXZ\x00\x00\x04\xe6\xd6\xb4\x46"[..];
    let refused = Some(UNSUPPORTED.to_owned());
    let input = Data::Opcodes(5000).bytes();
    for start in [
        "--arm=start=3",
        "--armthumb=start=1",
        "--ia64=start=8",
        "--riscv=start=1",
        "--powerpc=start=2",
        "--sparc=start=6",
        "--arm64=start=1",
    ] {
        let threaded = format!("{start} --lzma2");
        assert_eq!(
            coded(&threaded, &input, 4096),
            (header.to_vec(), refused.clone()),
            "{start}"
        );
        assert_eq!(coded(&threaded, b"", 4096).0.len(), 32, "{start}");
        assert_eq!(coded(&threaded, b"", 4096).1, None, "{start}");
        for unthreaded in [
            format!("-T1 {start} --lzma2"),
            format!("-F raw {start} --lzma2"),
        ] {
            for input in [&input[..], b""] {
                assert_eq!(
                    coded(&unthreaded, input, 4096),
                    (Vec::new(), refused.clone()),
                    "{unthreaded}"
                );
            }
        }
        let (raw, _) = coded("-F raw --lzma2", &input, 4096);
        assert_eq!(
            decoded(&format!("-F raw {start} --lzma2"), &raw),
            (Vec::new(), refused.clone()),
            "{start}"
        );
    }
    for start in [
        "--x86=start=1",
        "--ia64=start=16",
        "--riscv=start=2",
        "--arm=start=4",
    ] {
        assert_eq!(
            coded(&format!("{start} --lzma2"), &input, 4096).1,
            None,
            "{start}"
        );
    }
}

#[test]
fn tables_past_what_the_engine_addresses_are_xzs_failed_allocation() {
    let header = &b"\xfd7zXZ\x00\x00\x04\xe6\xd6\xb4\x46"[..];
    let refused = Some(NO_MEMORY.to_owned());
    for (options, written) in [
        ("--lzma2=dict=1536MiB", header),
        ("--lzma2=dict=256MiB", header),
        ("--x86 --lzma2=dict=512MiB,mf=hc3", header),
        ("-T1 --lzma2=dict=1536MiB", b""),
        ("-F raw --lzma2=dict=256MiB", b""),
        ("-F lzma --lzma1=dict=1536MiB", b""),
    ] {
        assert_eq!(
            coded(options, b"hello\n", 4096),
            (written.to_vec(), refused.clone()),
            "{options}"
        );
    }
    for options in [
        "--lzma2=dict=128MiB",
        "--lzma2=dict=256MiB,mf=hc3",
        "-9 -e",
        "-F lzma -9",
    ] {
        assert!(
            admitted(chain(options).1.first(), None).is_ok(),
            "{options}"
        );
    }
}

#[test]
fn tables_past_what_the_host_allows_are_xzs_failed_allocation() {
    // The hash table, and the links of a finder that keeps one for each
    // position; a tree's wait for input.
    for (options, mebibytes) in [
        ("-6", 17),
        ("-9 -e", 65),
        ("-T1 -9", 65),
        ("-3", 25),
        ("-F lzma -7", 33),
        ("-F raw --lzma2=dict=256MiB,mf=hc3", 1089),
    ] {
        let whole = coded(options, b"hello\n", 4096);
        assert_eq!(whole.1, None, "{options}");
        let allowed = within(mebibytes << 20, || coded(options, b"hello\n", 4096));
        assert_eq!(allowed, whole, "{options}");
        let refused = within((mebibytes - 2) << 20, || coded(options, b"hello\n", 4096));
        assert_eq!(refused.1.as_deref(), Some(NO_MEMORY), "{options}");
    }
}

#[test]
fn a_block_that_takes_over_anothers_tables_needs_no_room_for_them() {
    let input = Data::Opcodes(20000).bytes();
    let (first, rest) = input.split_at(8192);
    for options in [
        "-6 --block-size=8192",
        "-6 -T1 --block-size=8192",
        "-6 -T1 --block-list=8192,0",
    ] {
        let (container, settled) = chain(options);
        let mut out = Vec::new();
        let mut window = [0; 4096];
        let mut step = |encoder: &mut Encoder, input: &[u8], finish| {
            let step = encoder.step(input, &mut window, finish).unwrap();
            out.extend_from_slice(&window[..step.produced]);
            (step.ended, step.failure)
        };
        let mut encoder = within(18 << 20, || {
            let mut encoder = Encoder::new(&settled, container).unwrap();
            assert!(!step(&mut encoder, first, false).0, "{options}");
            encoder
        });
        let failure = within(1 << 20, || {
            let mut input = rest;
            loop {
                let (ended, failure) = step(&mut encoder, input, true);
                input = &[];
                if ended {
                    return failure.map(|failure| failure.reasons.join("\n"));
                }
            }
        });
        assert_eq!(failure, None, "{options}");
        assert_eq!(out, coded(options, &input, 4096).0, "{options}");
    }
    // Tables of another size are made afresh.
    let larger = "-6 -T1 --filters1=lzma2:preset=9 --block-list=8192,1:0";
    assert_eq!(coded(larger, &input, 4096).1, None);
    let refused = within(18 << 20, || coded(larger, &input, 4096)).1;
    assert!(refused.unwrap().contains("Cannot allocate memory"));
}

#[test]
fn a_raw_chain_ends_in_either_lzma_and_reads_only_as_it_was_written() {
    let input = Data::Opcodes(40000).bytes();
    let (alone, _) = coded("-F lzma", &input, 4096);
    assert_eq!(
        coded("-F raw --lzma1", &input, 4096),
        (alone[13..].to_vec(), None)
    );
    assert_eq!(coded("-F raw --lzma2", b"", 4096), (vec![0], None));
    let (raw, _) = coded("-F raw --lzma1=lc=0,lp=2,pb=1", &input, 4096);
    assert_eq!(
        decoded("-F raw --lzma1=lc=0,lp=2,pb=1", &raw),
        (input.clone(), None)
    );
    assert_eq!(decoded("-F raw --lzma1", &raw).1, Some(CORRUPT.to_owned()));
    let (wide, _) = coded("-F raw --lzma2", &Data::Opcodes(300_000).bytes(), 4096);
    assert_eq!(
        decoded("-F raw --lzma2=dict=4KiB", &wide).1,
        Some(CORRUPT.to_owned())
    );
    let (filtered, _) = coded("-F raw --x86 --lzma2", &input, 4096);
    assert_eq!(decoded("-F raw --x86 --lzma2", &filtered), (input, None));
    assert_eq!(
        decoded("-F raw --lzma1", &filtered).1,
        Some(CORRUPT.to_owned())
    );
}

#[test]
fn a_stored_block_holds_what_its_filters_were_fed() {
    let input = Data::Opcodes(150_000).bytes();
    let (_, settled) = chain("-C crc32 --x86 --delta=dist=2 --lzma2=preset=0");
    let options = settled.chain.last().and_then(Named::coder).unwrap();
    let mut filtered = input.clone();
    Stages::new(&specs(&settled.chain))
        .unwrap()
        .run(&mut filtered, true);
    assert_ne!(filtered, input);
    let mut data = Vec::new();
    assert!(Lzma2Encoder::new(&options).encode(&filtered, true, &mut data));
    let mut check = Check::Crc32.start();
    check.update(&input);
    let block = Block {
        stages: Stages::new(&specs(&settled.chain)).unwrap(),
        lzma2: None,
        flagged: Flagged::of(&settled.chain).unwrap(),
        specs: specs(&settled.chain),
        check,
        uncompressed: input.len() as u64,
        compressed: 0,
        data,
    };
    let mut writer = XzStreamEncoder::new(&settled, Check::Crc32, true);
    let mut out = Vec::new();
    assert!(!writer.encode(&[], false, &mut out).unwrap());
    let start = out.len();
    writer.store(block, &mut out).unwrap();
    writer.end(&mut out);
    let header = (out[start] as usize + 1) * 4;
    assert_eq!(out[start + 1] & 3, 0);
    assert!(
        out[start..start + header]
            .windows(3)
            .any(|flags| flags == STORED_FLAGS)
    );
    let chunks = &out[start + header..];
    assert_eq!(chunks[..3], [1, 0xff, 0xff]);
    assert_eq!(chunks[3..3 + 65536], input[..65536]);
    assert_eq!(decoded("--lzma2", &out), (input, None));
}

/// What xz writes for `input` until it gives the file or the run up,
/// the line it says, and whether the run ends there.
fn stopped(options: &str, input: &[u8]) -> (usize, String, bool) {
    let (container, settled) = chain(options);
    let encoder = Encoder::new(&settled, container).unwrap();
    let (out, failure) = tests::encode(encoder, input, 16384);
    let failure = failure.unwrap_or_else(|| panic!("{options} ended with no failure"));
    (out.len(), failure.reasons.join("\n"), failure.fatal)
}

#[test]
fn a_chain_a_later_block_cannot_start_ends_the_file_or_the_run() {
    let input = Data::Seq(20000).bytes();
    let changing = "xz: Error changing to filter chain 1: Unsupported options".to_owned();
    let bad = "--filters1='arm:start=3 lzma2'";
    assert_eq!(
        stopped(&format!("-T1 {bad} --block-list=30000,1:30000"), &input),
        (0, changing.clone(), true)
    );
    assert_eq!(
        stopped(&format!("-T1 {bad} --block-list=108894,1:30000"), &input),
        (0, changing.clone(), true)
    );
    assert_eq!(
        stopped(&format!("{bad} --block-list=30000,1:30000"), &input),
        (12, UNSUPPORTED.to_owned(), false)
    );
    assert_eq!(
        stopped(&format!("-T1 {bad} --block-list=1:30000"), &input),
        (0, UNSUPPORTED.to_owned(), false)
    );
    assert_eq!(
        stopped(&format!("{bad} --block-list=1:30000"), &input),
        (12, UNSUPPORTED.to_owned(), false)
    );
    let threaded = coded(&format!("{bad} --block-list=108894,1:30000"), &input, 16384);
    assert_eq!((threaded.0.len(), threaded.1), (4952, None));
    let unreached = coded(
        &format!("-T1 {bad} --block-list=200000,1:30000"),
        &input,
        16384,
    );
    assert_eq!((unreached.0.len(), unreached.1), (4948, None));
    let noise = Data::Noise(40000).bytes();
    assert_eq!(
        stopped(&format!("-T1 {bad} --block-list=30000,1:30000"), &noise),
        (24576, changing, true)
    );
    let long = Data::Noise(400_000).bytes();
    assert_eq!(
        stopped(&format!("{bad} --block-list=300000,1:30000"), &long),
        (12, UNSUPPORTED.to_owned(), false)
    );
    let two = format!("{bad} --block-list=32768,1:30000");
    let (container, settled) = chain(&two);
    for width in [1000, 16384, 32768] {
        let mut encoder = Encoder::new(&settled, container).unwrap();
        let mut window = [0; 65536];
        let mut written = 0;
        let mut said = None;
        for chunk in long.chunks(width) {
            let step = encoder.step(chunk, &mut window, false).unwrap();
            written += step.produced;
            if let Some(failure) = step.failure {
                said = Some(failure.reasons.join("\n"));
                break;
            }
        }
        assert_eq!(
            (written, said),
            (12, Some(UNSUPPORTED.to_owned())),
            "fed {width} bytes a call"
        );
    }
}

#[test]
fn output_goes_out_eight_kibibytes_at_a_time_until_the_file_ends() {
    let input = Data::Noise(300_000).bytes();
    let (container, settled) = chain("-T1 --lzma2=dict=64KiB");
    let mut encoder = Encoder::new(&settled, container).unwrap();
    let mut window = [0; 16384];
    let mut written = 0;
    for chunk in input.chunks(5000) {
        let step = encoder.step(chunk, &mut window, false).unwrap();
        written += step.produced;
        assert_eq!(written % 8192, 0);
        assert!(!step.ended);
    }
    assert!(written > 0);
    loop {
        let step = encoder.step(&[], &mut window, true).unwrap();
        written += step.produced;
        if step.ended {
            break;
        }
    }
    assert_eq!(
        written,
        coded("-T1 --lzma2=dict=64KiB", &input, 16384).0.len()
    );
}

fn described(options: &str, threads: u32, decode: bool) -> Vec<String> {
    let (container, settled) = chain(options);
    describe(&settled, container, threads, decode)
}

#[test]
fn xz_vv_names_each_filter_and_counts_each_ones_memory() {
    let six = "--lzma2=dict=8MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,mf=bt4,depth=0";
    let small = "dict=64KiB,lc=3,lp=0,pb=2,mode=normal,nice=64";
    let needed =
        |memory: u64| format!("{memory} MiB of memory is required. The limiter is disabled.");
    let will = |memory: u64| format!("Decompression will need {memory} MiB of memory.");
    let threads = "Using up to 14 threads.".to_owned();
    for (options, chain, lines) in [
        (
            "--x86 --lzma2",
            format!("--x86 {six}"),
            vec![threads.clone(), needed(2312), will(9)],
        ),
        (
            "--x86=start=4096 --lzma2",
            format!("--x86=start=4KiB {six}"),
            vec![threads.clone(), needed(2312), will(9)],
        ),
        (
            "--arm --armthumb --arm64 --lzma2",
            format!("--arm --armthumb --arm64 {six}"),
            vec![threads.clone(), needed(2312), will(9)],
        ),
        (
            "--powerpc --ia64 --sparc --lzma2",
            format!("--powerpc --ia64 --sparc {six}"),
            vec![threads.clone(), needed(2312), will(9)],
        ),
        (
            "--riscv --delta --lzma2=preset=0",
            "--riscv --delta=dist=1 --lzma2=dict=256KiB,lc=3,lp=0,pb=2,mode=fast,nice=128,mf=hc3,depth=4"
                .to_owned(),
            vec![threads.clone(), needed(81), will(1)],
        ),
        (
            "--x86 --delta=dist=2 --lzma2=dict=1MiB",
            "--x86 --delta=dist=2 --lzma2=dict=1MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,mf=bt4,depth=0"
                .to_owned(),
            vec![threads.clone(), needed(303), will(2)],
        ),
        (
            "--lzma2=dict=64KiB,nice=20",
            "--lzma2=dict=64KiB,lc=3,lp=0,pb=2,mode=normal,nice=20,mf=bt4,depth=0".to_owned(),
            vec![threads.clone(), needed(70), will(1)],
        ),
        (
            "--lzma2=preset=1",
            "--lzma2=dict=1MiB,lc=3,lp=0,pb=2,mode=fast,nice=128,mf=hc4,depth=8".to_owned(),
            vec![threads.clone(), needed(247), will(2)],
        ),
        (
            "--lzma2=dict=64KiB -9",
            "--lzma2=dict=64MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,mf=bt4,depth=0".to_owned(),
            vec![threads.clone(), needed(17488), will(65)],
        ),
        (
            "-T1 --delta=dist=256 --lzma2=dict=64KiB",
            format!("--delta=dist=256 --lzma2={small},mf=bt4,depth=0"),
            vec![needed(2), will(1)],
        ),
        (
            "-T1 --x86 --lzma2=dict=4KiB",
            "--x86 --lzma2=dict=4KiB,lc=3,lp=0,pb=2,mode=normal,nice=64,mf=bt4,depth=0".to_owned(),
            vec![needed(2), will(1)],
        ),
        (
            "-F raw --delta --lzma1=dict=64KiB",
            format!("--delta=dist=1 --lzma1={small},mf=bt4,depth=0"),
            vec![needed(2), will(1)],
        ),
        (
            "-F lzma --lzma1=dict=64KiB,mf=bt2",
            format!("--lzma1={small},mf=bt2,depth=0"),
            vec![needed(2), will(1)],
        ),
        (
            "-T1 --lzma2=dict=1536MiB",
            "--lzma2=dict=1536MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,mf=bt4,depth=0".to_owned(),
            vec![needed(16642), will(1537)],
        ),
        (
            "-T1 --lzma2=dict=300MiB,mf=bt2",
            "--lzma2=dict=300MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,mf=bt2,depth=0".to_owned(),
            vec![needed(2852), will(301)],
        ),
        (
            "-T1 --lzma2=dict=300MiB,mf=hc3",
            "--lzma2=dict=300MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,mf=hc3,depth=0".to_owned(),
            vec![needed(1715), will(301)],
        ),
        (
            "-T1 --lzma2=dict=300MiB,mf=bt3,nice=273,mode=fast",
            "--lzma2=dict=300MiB,lc=3,lp=0,pb=2,mode=fast,nice=273,mf=bt3,depth=0".to_owned(),
            vec![needed(2915), will(301)],
        ),
        (
            "-T1 --lzma2=dict=65537",
            "--lzma2=dict=65537,lc=3,lp=0,pb=2,mode=normal,nice=64,mf=bt4,depth=0".to_owned(),
            vec![needed(2), will(1)],
        ),
    ] {
        let mut expected = vec![format!("Filter chain: {chain}")];
        expected.extend(lines);
        assert_eq!(described(options, 14, false), expected, "{options}");
    }
    for (options, chain, memory) in [
        ("-F raw", six.to_owned(), 9),
        (
            "-F raw -9",
            "--lzma2=dict=64MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,mf=bt4,depth=0".to_owned(),
            65,
        ),
        (
            "-F raw --x86 --lzma1=dict=64KiB",
            format!("--x86 --lzma1={small},mf=bt4,depth=0"),
            1,
        ),
        ("-F raw --delta --lzma2", format!("--delta=dist=1 {six}"), 9),
    ] {
        assert_eq!(
            described(options, 14, true),
            [format!("Filter chain: {chain}"), needed(memory)],
            "{options}"
        );
    }
}

/// For a dictionary and a match finder, what liblzma 5.8.1 counts on the
/// pinned image: an encoder's memory and a decoder's, LZMA1 then LZMA2,
/// and the threaded encoder's with three threads.
type Counted = (u32, &'static str, [u64; 2], [u64; 2], u64);

const FINDERS: &[Counted] = &[
    (4096, "hc3", [1108319, 1174023], [70080, 70264], 12995501),
    (65536, "hc3", [1446239, 1511943], [131520, 131704], 14009261),
    (65537, "hc3", [1446244, 1511948], [131521, 131705], 14009276),
    (
        100000,
        "hc3",
        [1635791, 1701495],
        [165984, 166168],
        14577917,
    ),
    (
        1048576,
        "hc3",
        [8687967, 8753671],
        [1114560, 1114744],
        54609389,
    ),
    (
        3145728,
        "hc3",
        [26513759, 26579463],
        [3211712, 3211896],
        164711597,
    ),
    (
        16777216,
        "hc3",
        [126652767, 126718471],
        [16843200, 16843384],
        833190029,
    ),
    (
        16777217,
        "hc3",
        [160207204, 160272908],
        [16843201, 16843385],
        933853373,
    ),
    (
        33554432,
        "hc3",
        [252481887, 252547591],
        [33620416, 33620600],
        1663676045,
    ),
    (
        314572800,
        "hc3",
        [1798082911, 1798148615],
        [314638784, 314638968],
        13888206605,
    ),
    (
        1073741824,
        "hc3",
        [5973512543, 5973578247],
        [1073807808, 1073807992],
        46912684685,
    ),
    (
        1610612736,
        "hc3",
        [8926302559, 8926368263],
        [1610678720, 1610678904],
        70267011725,
    ),
    (4096, "hc4", [1370463, 1436167], [70080, 70264], 13781933),
    (65536, "hc4", [1708383, 1774087], [131520, 131704], 14795693),
    (65537, "hc4", [1708388, 1774092], [131521, 131705], 14795708),
    (
        100000,
        "hc4",
        [1897935, 1963639],
        [165984, 166168],
        15364349,
    ),
    (
        1048576,
        "hc4",
        [8950111, 9015815],
        [1114560, 1114744],
        55395821,
    ),
    (
        3145728,
        "hc4",
        [26775903, 26841607],
        [3211712, 3211896],
        165498029,
    ),
    (
        16777216,
        "hc4",
        [126914911, 126980615],
        [16843200, 16843384],
        833976461,
    ),
    (
        16777217,
        "hc4",
        [160469348, 160535052],
        [16843201, 16843385],
        934639805,
    ),
    (
        33554432,
        "hc4",
        [252744031, 252809735],
        [33620416, 33620600],
        1664462477,
    ),
    (
        314572800,
        "hc4",
        [2268107103, 2268172807],
        [314638784, 314638968],
        15298279181,
    ),
    (
        1073741824,
        "hc4",
        [6980407647, 6980473351],
        [1073807808, 1073807992],
        49933369997,
    ),
    (
        1610612736,
        "hc4",
        [11006939487, 11007005191],
        [1610678720, 1610678904],
        76508922509,
    ),
    (4096, "bt2", [1120611, 1186315], [70080, 70264], 13032377),
    (65536, "bt2", [1704291, 1769995], [131520, 131704], 14783417),
    (65537, "bt2", [1704300, 1770004], [131521, 131705], 14783444),
    (
        100000,
        "bt2",
        [2031699, 2097403],
        [165984, 166168],
        15765641,
    ),
    (
        1048576,
        "bt2",
        [11043171, 11108875],
        [1114560, 1114744],
        61675001,
    ),
    (
        3145728,
        "bt2",
        [30966115, 31031819],
        [3211712, 3211896],
        178068665,
    ),
    (
        16777216,
        "bt2",
        [160465251, 160530955],
        [16843200, 16843384],
        934627481,
    ),
    (
        16777217,
        "bt2",
        [160465260, 160530964],
        [16843201, 16843385],
        934627541,
    ),
    (
        33554432,
        "bt2",
        [319848803, 319914507],
        [33620416, 33620600],
        1865776793,
    ),
    (
        314572800,
        "bt2",
        [2989523299, 2989589003],
        [314638784, 314638968],
        17462527769,
    ),
    (
        1073741824,
        "bt2",
        [10201629027, 10201694731],
        [1073807808, 1073807992],
        59597034137,
    ),
    (
        1610612736,
        "bt2",
        [15301902691, 15301968395],
        [1610678720, 1610678904],
        89393812121,
    ),
    (4096, "bt3", [1124707, 1190411], [70080, 70264], 13044665),
    (65536, "bt3", [1708387, 1774091], [131520, 131704], 14795705),
    (65537, "bt3", [1708396, 1774100], [131521, 131705], 14795732),
    (
        100000,
        "bt3",
        [2035795, 2101499],
        [165984, 166168],
        15777929,
    ),
    (
        1048576,
        "bt3",
        [12882275, 12947979],
        [1114560, 1114744],
        67192313,
    ),
    (
        3145728,
        "bt3",
        [39096675, 39162379],
        [3211712, 3211896],
        202460345,
    ),
    (
        16777216,
        "bt3",
        [193761635, 193827339],
        [16843200, 16843384],
        1034516633,
    ),
    (
        16777217,
        "bt3",
        [227316076, 227381780],
        [16843201, 16843385],
        1135179989,
    ),
    (
        33554432,
        "bt3",
        [386699619, 386765323],
        [33620416, 33620600],
        2066329241,
    ),
    (
        314572800,
        "bt3",
        [3056374115, 3056439819],
        [314638784, 314638968],
        17663080217,
    ),
    (
        1073741824,
        "bt3",
        [10268479843, 10268545547],
        [1073807808, 1073807992],
        59797586585,
    ),
    (
        1610612736,
        "bt3",
        [15368753507, 15368819211],
        [1610678720, 1610678904],
        89594364569,
    ),
    (4096, "bt4", [1386851, 1452555], [70080, 70264], 13831097),
    (65536, "bt4", [1970531, 2036235], [131520, 131704], 15582137),
    (65537, "bt4", [1970540, 2036244], [131521, 131705], 15582164),
    (
        100000,
        "bt4",
        [2297939, 2363643],
        [165984, 166168],
        16564361,
    ),
    (
        1048576,
        "bt4",
        [13144419, 13210123],
        [1114560, 1114744],
        67978745,
    ),
    (
        3145728,
        "bt4",
        [39358819, 39424523],
        [3211712, 3211896],
        203246777,
    ),
    (
        16777216,
        "bt4",
        [194023779, 194089483],
        [16843200, 16843384],
        1035303065,
    ),
    (
        16777217,
        "bt4",
        [227578220, 227643924],
        [16843201, 16843385],
        1135966421,
    ),
    (
        33554432,
        "bt4",
        [386961763, 387027467],
        [33620416, 33620600],
        2067115673,
    ),
    (
        314572800,
        "bt4",
        [3526398307, 3526464011],
        [314638784, 314638968],
        19073152793,
    ),
    (
        1073741824,
        "bt4",
        [11275374947, 11275440651],
        [1073807808, 1073807992],
        62818271897,
    ),
    (
        1610612736,
        "bt4",
        [17449390435, 17449456139],
        [1610678720, 1610678904],
        95836275353,
    ),
];

#[test]
fn each_match_finder_counts_the_memory_liblzma_counts() {
    for &(dict, finder, encoders, decoders, threaded) in FINDERS {
        let options = format!("dict={dict},mf={finder}");
        let (_, lzma1) = chain(&format!("-F raw --lzma1={options}"));
        let (_, lzma2) = chain(&format!("--lzma2={options}"));
        assert_eq!(
            [lzma1.encoder_memory(), lzma2.encoder_memory()],
            encoders,
            "{options}"
        );
        assert_eq!(
            [lzma1.decoder_memory(), lzma2.decoder_memory()],
            decoders,
            "{options}"
        );
        assert_eq!(threaded_memory(&lzma2, 3), threaded, "{options}");
    }
    let (_, x86) = chain("--x86 --lzma2");
    assert_eq!(
        [1, 14].map(|threads| threaded_memory(&x86, threads)),
        [173_155_507, 2_423_743_626]
    );
    let (_, delta) = chain("--delta --lzma2");
    assert_eq!(threaded_memory(&delta, 2), 346_276_326);
    let (_, four) = chain("--delta --delta --x86 --lzma2");
    assert_eq!(threaded_memory(&four, 2), 346_279_078);
    let (_, small) = chain("--riscv --delta --lzma2=preset=0");
    assert_eq!(threaded_memory(&small, 14), 84_082_386);
}
