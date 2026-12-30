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

// The most entries of a subtree a walk reads whole from a mount that lists
// from its own store: a subtree read past it is declined, the walk reads that
// folder a level at a time, and it lets go of each subtree it has walked, so
// what a walk that reads as it goes holds grows with the folders on its path,
// not with the tree. A folder's own level is read whole, as its listing is
// one list. It is also how many rows a streamed walk looks ahead.
export const WALK_ROWS = 4096

// How many times the listings a mount reads at once a walk may hold, those
// still being read among them: the walk opens one as the next level's are read.
export const LISTINGS_HELD = 4

// The most bytes a read-ahead fetches for one file, as its listing sizes it,
// and the most one held batch holds. A larger file is left to the read that
// names it, and so is a file the listing does not size, unless its store reads
// a batch (`batchRead`) or named files together (`readMany`), which leaves out
// what passes this itself.
export const READ_AHEAD_BYTES = 1 << 20

// How many files a whole read reads ahead on a mount whose bytes the
// read-ahead hands over (`ReadBatch`): one that holds its data locally, or a
// store in a workspace that keeps no reads.
export const READ_AHEAD_HELD = 64
