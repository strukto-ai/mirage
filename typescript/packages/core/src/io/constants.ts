// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

// The bytes a stream hands on at a time, and how many a pipe holds before its
// writer waits.
export const CHUNK_SIZE = 16 * 1024
export const PIPE_CAPACITY = 4 * CHUNK_SIZE

/**
 * The max_memory a workspace runs under when it names none: with the 32 MB
 * read cache, 128 MB a workspace, 16 of them on a 2 GiB machine. Mirrors
 * Python's MAX_MEMORY.
 */
export const MAX_MEMORY = 96 * 1024 * 1024

/** The default decoded-byte ceiling for one buffered API reply. */
export const MAX_BODY_BYTES = 64 * 1024 * 1024

// About what JSON takes in memory beside its text: an object and each key of
// one, a list and each item of one.
export const OBJECT_BYTES = 56
export const KEY_BYTES = 48
export const LIST_BYTES = 32
export const ITEM_BYTES = 8

// What a spool keeps in memory before it moves to a file, and the block it
// reads and writes that file in.
export const SPOOL_MEMORY_LIMIT = 1024 * 1024
export const IO_BUFFER_SIZE = 256 * 1024

/** The most entries one archive may hold. Mirrors Python's `ARCHIVE_ENTRY_LIMIT`. */
export const ARCHIVE_ENTRY_LIMIT = 50_000

/** The most header bytes one archive may hold, its end record's included. Mirrors Python's `ARCHIVE_HEADER_BYTES`. */
export const ARCHIVE_HEADER_BYTES = 8 * 1024 * 1024

/** The most UTF-8 bytes in a root-relative path (msync's PATH_BYTES). */
export const ARCHIVE_PATH_BYTES = 4096
