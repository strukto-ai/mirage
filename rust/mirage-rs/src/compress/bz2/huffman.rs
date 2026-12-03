// Adapted from libbz2-rs-sys 0.2.5 (src/huffman.rs), a Rust
// translation of libbzip2 1.0.8.
// https://github.com/trifectatechfoundation/libbzip2-rs
// Licensed under the bzip2-1.0.6 license. See
// licenses/third_party/libbzip2-rs.txt. Altered: names in snake case.

use super::constants::{BZ_MAX_ALPHA_SIZE, BZ_MAX_CODE_LEN};

#[inline]
const fn weight_of(zz0: i32) -> i32 {
    zz0 & 0xffffff00u32 as i32
}

#[inline]
const fn depth_of(zz1: i32) -> i32 {
    zz1 & 0xff
}

#[inline]
fn add_weights(zw1: i32, zw2: i32) -> i32 {
    (weight_of(zw1)).wrapping_add(weight_of(zw2)) | (1 + Ord::max(depth_of(zw1), depth_of(zw2)))
}

#[inline]
fn upheap(
    heap: &mut [i32; BZ_MAX_ALPHA_SIZE + 2],
    weight: &mut [i32; BZ_MAX_ALPHA_SIZE * 2],
    mut z: usize,
) {
    let tmp = heap[z];
    while weight[tmp as usize] < weight[heap[z >> 1] as usize] {
        heap[z] = heap[z >> 1];
        z >>= 1;
    }
    heap[z] = tmp;
}

#[inline]
fn downheap(
    heap: &mut [i32; BZ_MAX_ALPHA_SIZE + 2],
    weight: &mut [i32; BZ_MAX_ALPHA_SIZE * 2],
    n_heap: usize,
    mut z: usize,
) {
    let tmp = heap[z];
    loop {
        let mut yy = z << 1;
        if yy > n_heap {
            break;
        }
        if yy < n_heap && weight[heap[yy + 1] as usize] < weight[heap[yy] as usize] {
            yy += 1;
        }
        if weight[tmp as usize] < weight[heap[yy] as usize] {
            break;
        }
        heap[z] = heap[yy];
        z = yy;
    }
    heap[z] = tmp;
}

pub(super) fn make_code_lengths(len: &mut [u8], freq: &[i32], alpha_size: usize, max_len: i32) {
    let mut n_nodes: usize;
    let mut n_heap: usize;
    let mut j: i32;
    let mut heap = [0i32; BZ_MAX_ALPHA_SIZE + 2];
    let mut weight = [0i32; BZ_MAX_ALPHA_SIZE * 2];
    let mut parent = [0i32; BZ_MAX_ALPHA_SIZE * 2];

    for i in 0..alpha_size {
        weight[i + 1] = (if freq[i] == 0 { 1 } else { freq[i] }) << 8;
    }

    loop {
        n_nodes = alpha_size;
        n_heap = 0;

        heap[0] = 0;
        weight[0] = 0;
        parent[0] = -2;

        parent[1..=alpha_size].fill(-1);

        for i in 1..=alpha_size {
            n_heap += 1;
            heap[n_heap] = i as i32;
            upheap(&mut heap, &mut weight, n_heap);
        }

        assert!(n_heap < (BZ_MAX_ALPHA_SIZE + 2));

        while n_heap > 1 {
            let n1 = heap[1] as usize;
            heap[1] = heap[n_heap];
            n_heap -= 1;
            downheap(&mut heap, &mut weight, n_heap, 1);
            let n2 = heap[1] as usize;
            heap[1] = heap[n_heap];
            n_heap -= 1;
            downheap(&mut heap, &mut weight, n_heap, 1);
            n_nodes += 1;
            parent[n1] = n_nodes as i32;
            parent[n2] = n_nodes as i32;
            weight[n_nodes] = add_weights(weight[n1], weight[n2]);
            parent[n_nodes] = -1;
            n_heap += 1;
            heap[n_heap] = n_nodes as i32;
            upheap(&mut heap, &mut weight, n_heap);
        }

        assert!(n_nodes < (BZ_MAX_ALPHA_SIZE * 2));

        let mut too_long = false;
        for i in 1..=alpha_size {
            j = 0;
            let mut k = i;
            while parent[k] >= 0 {
                k = parent[k] as usize;
                j += 1;
            }
            len[i - 1] = j as u8;
            if j > max_len {
                too_long = true;
            }
        }

        if !too_long {
            break;
        }

        for weight in weight[1..=alpha_size].iter_mut() {
            *weight = (1 + (*weight >> 8) / 2) << 8;
        }
    }
}

#[inline]
pub(super) fn assign_codes(code: &mut [u32], length: &[u8], min_len: u8, max_len: u8) {
    let mut vec: u32 = 0;
    for n in min_len..=max_len {
        for (i, &l) in length.iter().enumerate() {
            if l == n {
                code[i] = vec;
                vec += 1;
            }
        }
        vec <<= 1;
    }
}

#[inline(always)]
pub(super) fn create_decode_tables(
    limit: &mut [i32; 258],
    base: &mut [i32; 258],
    perm: &mut [u16; 258],
    length: &[u8],
    min_len: u8,
    max_len: u8,
) {
    assert!(length.len() <= 258);

    let mut pp = 0;
    for i in min_len..=max_len {
        for (j, e) in length.iter().enumerate() {
            if *e == i {
                perm[pp] = j as u16;
                pp += 1;
            }
        }
    }

    base[0..BZ_MAX_CODE_LEN].fill(0);

    for l in length {
        base[usize::from(*l) + 1] += 1;
    }

    for i in 1..BZ_MAX_CODE_LEN {
        base[i] += base[i - 1];
    }

    limit[0..BZ_MAX_CODE_LEN].fill(0);

    let mut vec = 0;
    for i in usize::from(min_len)..=usize::from(max_len) {
        vec += base[i + 1] - base[i];
        limit[i] = vec - 1;
        vec <<= 1;
    }

    for i in usize::from(min_len)..usize::from(max_len) {
        base[i + 1] = (2 * (limit[i] + 1)) - base[i + 1];
    }
}
