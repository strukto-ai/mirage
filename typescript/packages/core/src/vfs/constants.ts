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

import { Effect } from '../types.ts'

export const WALK_LIMIT = 1000

export const LOCAL_WALK_LIMIT = 10000

// Every effect that changes the mount: a read-only mount refuses these and
// admission judges them as writes.
export const WRITE_EFFECTS: readonly Effect[] = [
  Effect.WRITE,
  Effect.CREATE,
  Effect.REMOVE,
  Effect.RENAME,
  Effect.COPY,
  Effect.ATTR,
]

/**
 * The file names a service's search index may leave out: binary formats
 * (columnar data, model weights) a content index does not hold. A backend
 * whose search does not read every file's bytes keeps them unsearchable, so
 * grep and rg read such a file whatever its search answers. Mirrors Python's
 * UNSEARCHABLE.
 */
export const UNSEARCHABLE: readonly string[] = [
  '*.parquet',
  '*.orc',
  '*.feather',
  '*.arrow',
  '*.ipc',
  '*.hdf5',
  '*.h5',
  '*.safetensors',
  '*.gguf',
  '*.ggml',
  '*.bin',
  '*.pt',
  '*.pth',
  '*.ckpt',
  '*.onnx',
  '*.npy',
  '*.npz',
  '*.msgpack',
  '*.tflite',
  '*.pb',
  '*.model',
]
