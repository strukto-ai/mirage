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

import { describe, expect, it } from 'vitest'
import { GWS_VFS_MD, VFS_MD } from './gmail.ts'

describe('VFS_MD', () => {
  it('renders prefix and includes path anatomy + processed shape', () => {
    const rendered = VFS_MD.replace(/\{prefix\}/g, '/gmail')
    expect(rendered).toContain('<label>')
    expect(rendered).toContain('INBOX')
    expect(rendered).toContain('listing one queries\n  only that day')
    expect(rendered).toContain('processed by Mirage')
    expect(rendered).toContain('.body_text')
    expect(GWS_VFS_MD).toContain('`{cli} gmail` CLI')
  })

  it('documents file-per-message layout with sibling attachments dir', () => {
    const rendered = VFS_MD.replace(/\{prefix\}/g, '/gmail')
    expect(rendered).toContain('<subject>__<message-id>.gmail.json')
    expect(rendered).toContain('<subject>__<message-id>/')
    expect(rendered).toContain('holds attachments only')
    expect(rendered).toContain('.attachments[]')
  })

  it('mentions grep skips binary attachments', () => {
    const rendered = VFS_MD.replace(/\{prefix\}/g, '/gmail')
    expect(rendered).toContain('grep')
    expect(rendered.toLowerCase()).toContain('binary')
  })
})
