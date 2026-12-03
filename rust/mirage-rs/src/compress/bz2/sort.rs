// Adapted from libbz2-rs-sys 0.2.5 (src/blocksort.rs), a Rust
// translation of libbzip2 1.0.8.
// https://github.com/trifectatechfoundation/libbzip2-rs
// Licensed under the bzip2-1.0.6 license. See
// licenses/third_party/libbzip2-rs.txt. Altered: names in snake case, the block, its
// classes and the quadrant kept in buffers of their own, and the trace
// written into a string.

use std::cmp::Ordering;
use std::fmt::Write;

use super::constants::{BZ_N_OVERSHOOT, BZ_N_QSORT, BZ_N_RADIX};

/// Fallback O(N log(N)^2) sorting algorithm, for repetitive blocks
#[inline]
fn fallback_simple_sort(fmap: &mut [u32], eclass: &[u32], lo: i32, hi: i32) {
    let mut j: i32;
    let mut tmp: i32;
    let mut ec_tmp: u32;

    if lo == hi {
        return;
    }

    if hi - lo > 3 {
        for i in (lo..=hi - 4).rev() {
            tmp = fmap[i as usize] as i32;
            ec_tmp = eclass[tmp as usize];
            j = i + 4;
            while j <= hi && ec_tmp > eclass[fmap[j as usize] as usize] {
                fmap[(j - 4) as usize] = fmap[j as usize];
                j += 4;
            }
            fmap[(j - 4) as usize] = tmp as u32;
        }
    }

    for i in (lo..hi).rev() {
        tmp = fmap[i as usize] as i32;
        ec_tmp = eclass[tmp as usize];
        j = i + 1;
        while j <= hi && ec_tmp > eclass[fmap[j as usize] as usize] {
            fmap[(j - 1) as usize] = fmap[j as usize];
            j += 1;
        }
        fmap[(j - 1) as usize] = tmp as u32;
    }
}

const FALLBACK_QSORT_SMALL_THRESH: i32 = 10;
const FALLBACK_QSORT_STACK_SIZE: usize = 100;

fn fallback_qsort3(fmap: &mut [u32], eclass: &[u32], lo_st: i32, hi_st: i32) {
    let mut un_lo: i32;
    let mut un_hi: i32;
    let mut lt_lo: i32;
    let mut gt_hi: i32;
    let mut n: i32;
    let mut m: i32;
    let mut sp: usize;
    let mut lo: i32;
    let mut hi: i32;
    let mut stack_lo: [i32; FALLBACK_QSORT_STACK_SIZE] = [0; FALLBACK_QSORT_STACK_SIZE];
    let mut stack_hi: [i32; FALLBACK_QSORT_STACK_SIZE] = [0; FALLBACK_QSORT_STACK_SIZE];

    macro_rules! fpush {
        ($lz:expr, $hz:expr) => {
            stack_lo[sp] = $lz;
            stack_hi[sp] = $hz;
            sp += 1;
        };
    }

    macro_rules! fvswap {
        ($zzp1:expr, $zzp2:expr, $zzn:expr) => {
            let mut yyp1: i32 = $zzp1;
            let mut yyp2: i32 = $zzp2;
            let mut yyn: i32 = $zzn;

            while (yyn > 0) {
                fmap.swap(yyp1 as usize, yyp2 as usize);
                yyp1 += 1;
                yyp2 += 1;
                yyn -= 1;
            }
        };
    }

    let mut r = 0u32;

    sp = 0;
    fpush!(lo_st, hi_st);

    while sp > 0 {
        assert!(sp < FALLBACK_QSORT_STACK_SIZE - 1);

        sp -= 1;
        lo = stack_lo[sp];
        hi = stack_hi[sp];

        if hi - lo < FALLBACK_QSORT_SMALL_THRESH {
            fallback_simple_sort(fmap, eclass, lo, hi);
            continue;
        }

        r = r.wrapping_mul(7621).wrapping_add(1).wrapping_rem(32768);
        let index = match r.wrapping_rem(3) {
            0 => fmap[lo as usize],
            1 => fmap[((lo + hi) >> 1) as usize],
            _ => fmap[hi as usize],
        };
        let med = eclass[index as usize];

        lt_lo = lo;
        un_lo = lo;

        gt_hi = hi;
        un_hi = hi;

        loop {
            while un_lo <= un_hi {
                let a = eclass[fmap[un_lo as usize] as usize];
                let b = med;

                if a > b {
                    break;
                } else if a == b {
                    fmap.swap(un_lo as usize, lt_lo as usize);
                    lt_lo += 1;
                    un_lo += 1;
                } else {
                    un_lo += 1;
                }
            }

            while un_lo <= un_hi {
                let a = eclass[fmap[un_hi as usize] as usize];
                let b = med;

                if a < b {
                    break;
                } else if a == b {
                    fmap.swap(un_hi as usize, gt_hi as usize);
                    gt_hi -= 1;
                    un_hi -= 1;
                } else {
                    un_hi -= 1;
                }
            }

            if un_lo > un_hi {
                break;
            }

            fmap.swap(un_lo as usize, un_hi as usize);
            un_lo += 1;
            un_hi -= 1;
        }

        debug_assert_eq!(un_hi, un_lo - 1, "fallback_qsort3(2)");

        if gt_hi < lt_lo {
            continue;
        }

        n = Ord::min(lt_lo - lo, un_lo - lt_lo);
        fvswap!(lo, un_lo - n, n);
        m = Ord::min(hi - gt_hi, gt_hi - un_hi);
        fvswap!(un_lo, hi - m + 1, m);

        n = lo + un_lo - lt_lo - 1;
        m = hi - (gt_hi - un_hi) + 1;

        if n - lo > hi - m {
            fpush!(lo, n);
            fpush!(m, hi);
        } else {
            fpush!(m, hi);
            fpush!(lo, n);
        }
    }
}

pub(super) fn fallback_sort(
    fmap: &mut [u32],
    block: &[u8],
    eclass: &mut [u32],
    bhtab: &mut [u32],
    nblock: usize,
    verb: i32,
    trace: &mut String,
) {
    macro_rules! SET_BH {
        ($zz:expr) => {
            bhtab[$zz as usize >> 5] |= 1 << ($zz & 31);
        };
    }

    macro_rules! CLEAR_BH {
        ($zz:expr) => {
            bhtab[$zz as usize >> 5] &= !(1 << ($zz & 31));
        };
    }

    macro_rules! ISSET_BH {
        ($zz:expr) => {
            bhtab[$zz as usize >> 5] & 1u32 << ($zz & 31) != 0
        };
    }

    macro_rules! UNALIGNED_BH {
        ($zz:expr) => {
            ($zz & 0x01f) != 0
        };
    }

    macro_rules! WORD_BH {
        ($zz:expr) => {
            bhtab[$zz as usize >> 5]
        };
    }

    let mut ftab: [i32; 257] = [0; 257];

    if verb >= 4 {
        let _ = writeln!(trace, "        bucket sorting ...");
    }

    {
        let eclass8 = &block[..nblock];

        for e in eclass8.iter() {
            ftab[usize::from(*e)] += 1;
        }

        for i in 1..257 {
            ftab[i] += ftab[i - 1];
        }

        for (i, e) in eclass8.iter().enumerate() {
            let j = usize::from(*e);
            let k = ftab[j] - 1;
            ftab[j] = k;
            fmap[k as usize] = i as u32;
        }
    }

    bhtab[0..2 + nblock / 32].fill(0);

    for i in 0..256 {
        SET_BH!(ftab[i]);
    }

    for i in 0..32 {
        SET_BH!(nblock + 2 * i);
        CLEAR_BH!(nblock + 2 * i + 1);
    }

    let nblock = nblock as i32;
    let mut depth = 1;
    let mut k: i32;
    let mut l: i32;
    loop {
        if verb >= 4 {
            let _ = write!(trace, "        depth {:>6} has ", depth);
        }
        let mut j = 0;
        for (i, x) in fmap[..nblock as usize].iter().enumerate() {
            if ISSET_BH!(i) {
                j = i;
            }
            k = x.wrapping_sub(depth as u32) as i32;
            if k < 0 {
                k += nblock;
            }
            eclass[k as usize] = j as u32;
        }

        let mut n_not_done = 0;
        let mut r = -1;
        loop {
            k = r + 1;
            while ISSET_BH!(k) && UNALIGNED_BH!(k) {
                k += 1;
            }
            if ISSET_BH!(k) {
                while WORD_BH!(k) == 0xffffffff {
                    k += 32;
                }
                while ISSET_BH!(k) {
                    k += 1;
                }
            }
            l = k - 1;
            if l >= nblock {
                break;
            }
            while !ISSET_BH!(k) && UNALIGNED_BH!(k) {
                k += 1;
            }
            if !ISSET_BH!(k) {
                while WORD_BH!(k) == 0x00000000 {
                    k += 32;
                }
                while !ISSET_BH!(k) {
                    k += 1;
                }
            }
            r = k - 1;
            if r >= nblock {
                break;
            }

            if r > l {
                n_not_done += r - l + 1;
                fallback_qsort3(fmap, eclass, l, r);

                let mut cc = -1;
                for (i, x) in fmap[l as usize..=r as usize].iter().enumerate() {
                    let cc1 = eclass[*x as usize] as i32;
                    if cc != cc1 {
                        SET_BH!(l + i as i32);
                        cc = cc1;
                    }
                }
            }
        }
        if verb >= 4 {
            let _ = writeln!(trace, "{:>6} unresolved strings", n_not_done);
        }
        depth *= 2;
        if depth > nblock || n_not_done == 0 {
            break;
        }
    }

    if verb >= 4 {
        let _ = writeln!(trace, "        reconstructing block ...");
    }
}

#[inline]
fn main_gt_u(
    mut i1: u32,
    mut i2: u32,
    block: &[u8],
    quadrant: &[u16],
    nblock: u32,
    budget: &mut i32,
) -> bool {
    debug_assert_ne!(i1, i2, "main_gt_u");

    let chunk1 = &block[i1 as usize..][..12];
    let chunk2 = &block[i2 as usize..][..12];

    for (c1, c2) in chunk1.chunks_exact(4).zip(chunk2.chunks_exact(4)) {
        let c1 = u32::from_be_bytes(c1[..4].try_into().unwrap());
        let c2 = u32::from_be_bytes(c2[..4].try_into().unwrap());

        if c1 != c2 {
            return c1 > c2;
        }
    }

    i1 += 12;
    i2 += 12;

    for _ in 0..nblock.div_ceil(8) {
        let b1 = &block[i1 as usize..][..8];
        let b2 = &block[i2 as usize..][..8];

        let q1 = &quadrant[i1 as usize..][..8];
        let q2 = &quadrant[i2 as usize..][..8];

        if b1 != b2 || q1 != q2 {
            for (((c1, c2), s1), s2) in b1.iter().zip(b2).zip(q1).zip(q2) {
                if c1 != c2 {
                    return c1 > c2;
                }
                if s1 != s2 {
                    return s1 > s2;
                }
            }
        }

        i1 += 8;
        i2 += 8;

        if i1 >= nblock {
            i1 = i1.wrapping_sub(nblock);
        }
        if i2 >= nblock {
            i2 = i2.wrapping_sub(nblock);
        }

        *budget -= 1;
    }

    false
}

static INCS: [i32; 14] = [
    1, 4, 13, 40, 121, 364, 1093, 3280, 9841, 29524, 88573, 265720, 797161, 2391484,
];

#[allow(clippy::too_many_arguments)]
fn main_simple_sort(
    ptr: &mut [u32],
    block: &[u8],
    quadrant: &[u16],
    nblock: usize,
    lo: i32,
    hi: i32,
    d: u32,
    budget: &mut i32,
) {
    let big_n = hi - lo + 1;

    let Some(index) = INCS.iter().position(|&e| e >= big_n) else {
        return;
    };

    for &h in INCS[..index].iter().rev() {
        for i in lo + h..=hi {
            let v = ptr[i as usize];
            let mut j = i;
            while main_gt_u(
                (ptr[(j - h) as usize]).wrapping_add(d),
                v.wrapping_add(d),
                block,
                quadrant,
                nblock as u32,
                budget,
            ) {
                ptr[j as usize] = ptr[(j - h) as usize];
                j -= h;
                if j < lo + h {
                    break;
                }
            }
            ptr[j as usize] = v;
            if *budget < 0 {
                return;
            }
        }
    }
}

#[inline]
fn median_of_3(mut a: u8, mut b: u8, mut c: u8) -> u8 {
    if a > b {
        (a, b) = (b, a);
    }
    if a > c {
        (_, c) = (c, a);
    }
    if b > c {
        (b, _) = (c, b);
    }

    debug_assert!(a <= b && b <= c);

    b
}

const MAIN_QSORT_SMALL_THRESH: i32 = 20;
const MAIN_QSORT_DEPTH_THRESH: u32 = BZ_N_RADIX + BZ_N_QSORT;
const MAIN_QSORT_STACK_SIZE: i32 = 100;

#[allow(clippy::too_many_arguments)]
fn main_qsort3(
    ptr: &mut [u32],
    block: &[u8],
    quadrant: &[u16],
    nblock: usize,
    lo_st: i32,
    hi_st: i32,
    d_st: u32,
    budget: &mut i32,
) {
    let mut un_lo: i32;
    let mut un_hi: i32;
    let mut lt_lo: i32;
    let mut gt_hi: i32;

    let mut stack = [(0i32, 0i32, 0u32); 100];

    stack[0] = (lo_st, hi_st, d_st);

    let mut sp = 1;
    while sp > 0 {
        assert!(sp < MAIN_QSORT_STACK_SIZE as usize - 2);

        sp -= 1;

        let (lo, hi, d) = stack[sp];

        if hi - lo < MAIN_QSORT_SMALL_THRESH || d > MAIN_QSORT_DEPTH_THRESH {
            main_simple_sort(ptr, block, quadrant, nblock, lo, hi, d, budget);
            if *budget < 0 {
                return;
            }
        } else {
            let med = median_of_3(
                block[(ptr[lo as usize]).wrapping_add(d) as usize],
                block[(ptr[hi as usize]).wrapping_add(d) as usize],
                block[((ptr[((lo + hi) >> 1) as usize]).wrapping_add(d) as isize) as usize],
            );
            lt_lo = lo;
            un_lo = lt_lo;
            gt_hi = hi;
            un_hi = gt_hi;
            loop {
                while un_lo <= un_hi {
                    match u8::cmp(&block[(ptr[un_lo as usize]).wrapping_add(d) as usize], &med) {
                        Ordering::Greater => break,
                        Ordering::Equal => {
                            ptr.swap(un_lo as usize, lt_lo as usize);
                            lt_lo += 1;
                            un_lo += 1;
                        }
                        Ordering::Less => un_lo += 1,
                    }
                }
                while un_lo <= un_hi {
                    match u8::cmp(&block[(ptr[un_hi as usize]).wrapping_add(d) as usize], &med) {
                        Ordering::Less => break,
                        Ordering::Equal => {
                            ptr.swap(un_hi as usize, gt_hi as usize);
                            gt_hi -= 1;
                            un_hi -= 1;
                        }
                        Ordering::Greater => un_hi -= 1,
                    }
                }
                if un_lo > un_hi {
                    break;
                }
                ptr.swap(un_lo as usize, un_hi as usize);
                un_lo += 1;
                un_hi -= 1;
            }
            if gt_hi < lt_lo {
                stack[sp] = (lo, hi, d + 1);
                sp += 1;
            } else {
                let n = Ord::min(lt_lo - lo, un_lo - lt_lo);
                for (yyp1, yyp2) in (lo..lo + n).zip(un_lo - n..un_lo) {
                    ptr.swap(yyp1 as usize, yyp2 as usize);
                }

                let m = Ord::min(hi - gt_hi, gt_hi - un_hi);
                for (yyp1, yyp2) in (un_lo..un_lo + m).zip(hi - m + 1..hi + 1) {
                    ptr.swap(yyp1 as usize, yyp2 as usize);
                }

                let n = lo + un_lo - lt_lo - 1;
                let m = hi - (gt_hi - un_hi) + 1;

                let mut next = [(lo, n, d), (m, hi, d), (n + 1, m - 1, d + 1)];

                if next[0].1 - next[0].0 < next[1].1 - next[1].0 {
                    next.swap(0, 1);
                }

                if next[1].1 - next[1].0 < next[2].1 - next[2].0 {
                    next.swap(1, 2);
                }

                if next[0].1 - next[0].0 < next[1].1 - next[1].0 {
                    next.swap(0, 1);
                }

                stack[sp..][..next.len()].copy_from_slice(&next);
                sp += next.len();
            }
        }
    }
}
#[allow(clippy::too_many_arguments)]
pub(super) fn main_sort(
    ptr: &mut [u32],
    block: &mut [u8],
    quadrant: &mut [u16],
    ftab: &mut [u32],
    nblock: usize,
    verb: i32,
    budget: &mut i32,
    trace: &mut String,
) {
    let mut j: i32;
    let mut k: usize;
    let mut ss: i32;
    let mut sb: i32;
    let mut big_done: [bool; 256] = [false; 256];
    let mut copy_start: [i32; 256] = [0; 256];
    let mut copy_end: [i32; 256] = [0; 256];
    let mut c1: u8;
    let mut s: u16;
    if verb >= 4 {
        let _ = writeln!(trace, "        main sort initialise ...");
    }

    ftab.fill(0);

    j = (block[0] as i32) << 8;
    for &block in block[..nblock].iter().rev() {
        j = (j >> 8) | (i32::from(block) << 8);
        ftab[j as usize] += 1;
    }

    for i in 0..BZ_N_OVERSHOOT {
        block[nblock + i] = block[i];
    }

    if verb >= 4 {
        let _ = writeln!(trace, "        bucket sorting ...");
    }

    for i in 1..=65536 {
        ftab[i] += ftab[i - 1];
    }

    s = u16::from(block[0]) << 8;

    for (i, &block) in block[..nblock].iter().enumerate().rev() {
        s = (s >> 8) | (u16::from(block) << 8);
        j = ftab[usize::from(s)] as i32 - 1;
        ftab[usize::from(s)] = j as u32;
        ptr[j as usize] = i as u32;
    }

    big_done.fill(false);
    let mut running_order: [i32; 256] = core::array::from_fn(|i| i as i32);

    let mut vv: i32;
    let mut h: i32 = 1;
    loop {
        h = 3 * h + 1;
        if h > 256 {
            break;
        }
    }

    macro_rules! BIGFREQ {
        ($b:expr) => {
            ftab[(($b) + 1) << 8] - ftab[($b) << 8]
        };
    }

    loop {
        h /= 3;
        for i in h..256 {
            vv = running_order[i as usize];
            j = i;
            while BIGFREQ!(running_order[(j - h) as usize] as usize) > BIGFREQ!(vv as usize) {
                running_order[j as usize] = running_order[(j - h) as usize];
                j -= h;
                if j < h {
                    break;
                }
            }
            running_order[j as usize] = vv;
        }
        if h == 1 {
            break;
        }
    }

    let mut num_qsorted = 0;

    for i in 0..255 + 1 {
        ss = running_order[i as usize];

        const SETMASK: u32 = 1 << 21;
        const CLEARMASK: u32 = !SETMASK;

        for j in 0..255 + 1 {
            if j != ss {
                sb = (ss << 8) + j;
                if ftab[sb as usize] & SETMASK == 0 {
                    let lo = (ftab[sb as usize] & CLEARMASK) as i32;
                    let hi = ((ftab[sb as usize + 1] & CLEARMASK).wrapping_sub(1)) as i32;

                    if hi > lo {
                        if verb >= 4 {
                            let _ = writeln!(
                                trace,
                                "        qsort [{:#x}, {:#x}]   done {}   this {}",
                                ss,
                                j,
                                num_qsorted,
                                hi - lo + 1,
                            );
                        }
                        main_qsort3(ptr, block, quadrant, nblock, lo, hi, 2, budget);
                        num_qsorted += hi - lo + 1;
                        if *budget < 0 {
                            return;
                        }
                    }
                }
                ftab[sb as usize] |= SETMASK;
            }
        }
        assert!(!big_done[ss as usize]);

        {
            for j in 0..=255 {
                copy_start[j] = (ftab[(j << 8) + ss as usize] & CLEARMASK) as i32;
                copy_end[j] = (ftab[(j << 8) + ss as usize + 1] & CLEARMASK) as i32 - 1;
            }

            j = (ftab[(ss as usize) << 8] & CLEARMASK) as i32;
            while j < copy_start[ss as usize] {
                let v = match ptr[j as usize] {
                    0 => nblock,
                    n => n as usize,
                };
                k = v.wrapping_sub(1);
                c1 = block[k];
                if !big_done[c1 as usize] {
                    let fresh11 = copy_start[c1 as usize];
                    copy_start[c1 as usize] += 1;
                    ptr[fresh11 as usize] = k as u32;
                }
                j += 1;
            }

            j = (ftab[(ss as usize + 1) << 8] & CLEARMASK) as i32 - 1;
            while j > copy_end[ss as usize] {
                let v = match ptr[j as usize] {
                    0 => nblock,
                    n => n as usize,
                };
                k = v.wrapping_sub(1);
                c1 = block[k];
                if !big_done[c1 as usize] {
                    let fresh12 = copy_end[c1 as usize];
                    copy_end[c1 as usize] -= 1;
                    ptr[fresh12 as usize] = k as u32;
                }
                j -= 1;
            }
        }

        assert!(
            (copy_start[ss as usize] - 1 == copy_end[ss as usize])
                || (copy_start[ss as usize] == 0 && copy_end[ss as usize] == nblock as i32 - 1)
        );

        for j in 0..=255 {
            ftab[(j << 8) + ss as usize] |= SETMASK
        }

        big_done[ss as usize] = true;

        if i < 255 {
            let bb_start = ftab[(ss as usize) << 8] & CLEARMASK;
            let bb_size = (ftab[(ss as usize + 1) << 8] & CLEARMASK) as i32 - bb_start as i32;

            fn highest_one(x: i32) -> Option<u32> {
                match x {
                    0 => None,
                    _ => Some(i32::BITS - 1 - x.leading_zeros()),
                }
            }

            let shifts = if bb_size <= 65_534 {
                0
            } else {
                highest_one(bb_size).unwrap() - 15
            };

            let ptr = &ptr[bb_start as usize..][..bb_size as usize];
            for j in (0..bb_size).rev() {
                let a2update = ptr[j as usize] as usize;
                let q_val: u16 = (j >> shifts) as u16;
                quadrant[a2update] = q_val;
                if a2update < BZ_N_OVERSHOOT {
                    quadrant[a2update + nblock] = q_val;
                }
            }

            assert!(((bb_size - 1) >> shifts) <= 65535);
        }
    }
    if verb >= 4 {
        let _ = writeln!(
            trace,
            "        {} pointers, {} sorted, {} scanned",
            nblock,
            num_qsorted,
            nblock - num_qsorted as usize,
        );
    }
}

pub(super) fn sized(eclass: &mut Vec<u32>, nblock: usize) -> &mut [u32] {
    if eclass.len() < nblock {
        eclass.resize(nblock, 0);
    }
    &mut eclass[..nblock]
}
