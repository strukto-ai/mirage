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

import { asObj, asObjArr } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'

export const WHITE = { red: 1, green: 1, blue: 1 }

function themeColor(colorType: string, rgbColor: JsonObj): JsonObj {
  return { colorType, color: { rgbColor } }
}

export const SPREADSHEET_THEME: JsonObj = {
  primaryFontFamily: 'Arial',
  themeColors: [
    themeColor('TEXT', {}),
    themeColor('BACKGROUND', WHITE),
    themeColor('ACCENT1', { red: 0.25882354, green: 0.52156866, blue: 0.95686275 }),
    themeColor('ACCENT2', { red: 0.91764706, green: 0.2627451, blue: 0.20784314 }),
    themeColor('ACCENT3', { red: 0.9843137, green: 0.7372549, blue: 0.015686275 }),
    themeColor('ACCENT4', { red: 0.20392157, green: 0.65882355, blue: 0.3254902 }),
    themeColor('ACCENT5', { red: 1, green: 0.42745098, blue: 0.003921569 }),
    themeColor('ACCENT6', { red: 0.27450982, green: 0.7411765, blue: 0.7764706 }),
    themeColor('LINK', { red: 0.06666667, green: 0.33333334, blue: 0.8 }),
  ],
}

// A format with the plain color beside a theme's, which is what a cell shows.
export function themed(format: JsonObj, field: string): JsonObj {
  const { themeColor: named } = asObj(format[`${field}Style`])
  const theme = asObjArr(SPREADSHEET_THEME.themeColors).find((one) => one.colorType === named)
  return theme === undefined ? format : { ...format, [field]: asObj(theme.color).rgbColor ?? {} }
}
