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

export class SimworldError extends Error {}
export class ResetBodyError extends SimworldError {}
export class TenantError extends SimworldError {}
export class SeedError extends SimworldError {}
export class FixtureError extends SimworldError {}
export class RouteError extends SimworldError {}
export class FaultError extends SimworldError {}
export class ProfileError extends SimworldError {}
export class SnapshotError extends SimworldError {}
export class NoRunError extends SimworldError {}
export class RunExistsError extends SimworldError {}
export class LaunchAbortedError extends SimworldError {
  constructor() {
    super('launch aborted')
  }
}
