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

import type { Schema } from '../wire/fields.ts'

// The fields each Drive v3 resource has, which a `fields` selection is
// checked against: the Drive API discovery document (revision 20261117),
// every property of each schema the fake serves and of the schemas they
// reach. A nested object is a schema of its own; null is a value with
// nothing selectable inside, exportLinks' map included; `keys` is a map
// whose keys the caller names (appProperties, properties).

export const USER: Schema = {
  displayName: null,
  emailAddress: null,
  kind: null,
  me: null,
  permissionId: null,
  photoLink: null,
}

const LABEL: Schema = {
  fields: null,
  id: null,
  kind: null,
  revisionId: null,
}

const DECRYPTION_METADATA: Schema = {
  aes256GcmChunkSize: null,
  encryptionResourceKeyHash: null,
  jwt: null,
  kaclsId: null,
  kaclsName: null,
  keyFormat: null,
  wrappedKey: null,
}

const CLIENT_ENCRYPTION_DETAILS: Schema = {
  decryptionMetadata: DECRYPTION_METADATA,
  encryptionState: null,
}

const DOWNLOAD_RESTRICTION: Schema = {
  restrictedForReaders: null,
  restrictedForWriters: null,
}

const DOWNLOAD_RESTRICTIONS_METADATA: Schema = {
  effectiveDownloadRestrictionWithContext: DOWNLOAD_RESTRICTION,
  itemDownloadRestriction: DOWNLOAD_RESTRICTION,
}

const CONTENT_RESTRICTION: Schema = {
  ownerRestricted: null,
  readOnly: null,
  reason: null,
  restrictingUser: USER,
  restrictionTime: null,
  systemRestricted: null,
  type: null,
}

export const PERMISSION: Schema = {
  allowFileDiscovery: null,
  deleted: null,
  displayName: null,
  domain: null,
  emailAddress: null,
  expirationTime: null,
  id: null,
  inheritedPermissionsDisabled: null,
  kind: null,
  pendingOwner: null,
  permissionDetails: {
    inherited: null,
    inheritedFrom: null,
    permissionType: null,
    role: null,
  },
  photoLink: null,
  role: null,
  teamDrivePermissionDetails: {
    inherited: null,
    inheritedFrom: null,
    role: null,
    teamDrivePermissionType: null,
  },
  type: null,
  view: null,
}

export const FILE: Schema = {
  appProperties: 'keys',
  capabilities: {
    canAcceptOwnership: null,
    canAccessViaGenAi: null,
    canAddChildren: null,
    canAddFolderFromAnotherDrive: null,
    canAddMyDriveParent: null,
    canChangeCopyRequiresWriterPermission: null,
    canChangeItemDownloadRestriction: null,
    canChangeSecurityUpdateEnabled: null,
    canChangeViewersCanCopyContent: null,
    canComment: null,
    canCopy: null,
    canDelete: null,
    canDeleteChildren: null,
    canDisableInheritedPermissions: null,
    canDownload: null,
    canEdit: null,
    canEnableInheritedPermissions: null,
    canListChildren: null,
    canModifyContent: null,
    canModifyContentRestriction: null,
    canModifyEditorContentRestriction: null,
    canModifyLabels: null,
    canModifyOwnerContentRestriction: null,
    canMoveChildrenOutOfDrive: null,
    canMoveChildrenOutOfTeamDrive: null,
    canMoveChildrenWithinDrive: null,
    canMoveChildrenWithinTeamDrive: null,
    canMoveItemIntoTeamDrive: null,
    canMoveItemOutOfDrive: null,
    canMoveItemOutOfTeamDrive: null,
    canMoveItemWithinDrive: null,
    canMoveItemWithinTeamDrive: null,
    canMoveTeamDriveItem: null,
    canReadDrive: null,
    canReadLabels: null,
    canReadRevisions: null,
    canReadTeamDrive: null,
    canRemoveChildren: null,
    canRemoveContentRestriction: null,
    canRemoveMyDriveParent: null,
    canRename: null,
    canShare: null,
    canStartApproval: null,
    canTrash: null,
    canTrashChildren: null,
    canUntrash: null,
  },
  clientEncryptionDetails: CLIENT_ENCRYPTION_DETAILS,
  contentHints: {
    indexableText: null,
    thumbnail: {
      image: null,
      mimeType: null,
    },
  },
  contentRestrictions: CONTENT_RESTRICTION,
  copyRequiresWriterPermission: null,
  createdTime: null,
  description: null,
  downloadRestrictions: DOWNLOAD_RESTRICTIONS_METADATA,
  driveId: null,
  explicitlyTrashed: null,
  exportLinks: null,
  fileExtension: null,
  folderColorRgb: null,
  fullFileExtension: null,
  hasAugmentedPermissions: null,
  hasThumbnail: null,
  headRevisionId: null,
  iconLink: null,
  id: null,
  imageMediaMetadata: {
    aperture: null,
    cameraMake: null,
    cameraModel: null,
    colorSpace: null,
    exposureBias: null,
    exposureMode: null,
    exposureTime: null,
    flashUsed: null,
    focalLength: null,
    height: null,
    isoSpeed: null,
    lens: null,
    location: {
      altitude: null,
      latitude: null,
      longitude: null,
    },
    maxApertureValue: null,
    meteringMode: null,
    rotation: null,
    sensor: null,
    subjectDistance: null,
    time: null,
    whiteBalance: null,
    width: null,
  },
  inheritedPermissionsDisabled: null,
  isAppAuthorized: null,
  kind: null,
  labelInfo: {
    labels: LABEL,
  },
  lastModifyingUser: USER,
  linkShareMetadata: {
    securityUpdateEligible: null,
    securityUpdateEnabled: null,
  },
  md5Checksum: null,
  mimeType: null,
  modifiedByMe: null,
  modifiedByMeTime: null,
  modifiedTime: null,
  name: null,
  originalFilename: null,
  ownedByMe: null,
  owners: USER,
  parents: null,
  permissionIds: null,
  permissions: PERMISSION,
  properties: 'keys',
  quotaBytesUsed: null,
  resourceKey: null,
  sha1Checksum: null,
  sha256Checksum: null,
  shared: null,
  sharedWithMeTime: null,
  sharingUser: USER,
  shortcutDetails: {
    targetId: null,
    targetMimeType: null,
    targetResourceKey: null,
  },
  size: null,
  spaces: null,
  starred: null,
  teamDriveId: null,
  thumbnailLink: null,
  thumbnailVersion: null,
  trashed: null,
  trashedTime: null,
  trashingUser: USER,
  version: null,
  videoMediaMetadata: {
    durationMillis: null,
    height: null,
    width: null,
  },
  viewedByMe: null,
  viewedByMeTime: null,
  viewersCanCopyContent: null,
  webContentLink: null,
  webViewLink: null,
  writersCanShare: null,
}

export const FILE_LIST: Schema = {
  files: FILE,
  incompleteSearch: null,
  kind: null,
  nextPageToken: null,
}

const TEAM_DRIVE: Schema = {
  backgroundImageFile: {
    id: null,
    width: null,
    xCoordinate: null,
    yCoordinate: null,
  },
  backgroundImageLink: null,
  capabilities: {
    canAddChildren: null,
    canChangeCopyRequiresWriterPermissionRestriction: null,
    canChangeDomainUsersOnlyRestriction: null,
    canChangeDownloadRestriction: null,
    canChangeSharingFoldersRequiresOrganizerPermissionRestriction: null,
    canChangeTeamDriveBackground: null,
    canChangeTeamMembersOnlyRestriction: null,
    canComment: null,
    canCopy: null,
    canDeleteChildren: null,
    canDeleteTeamDrive: null,
    canDownload: null,
    canEdit: null,
    canListChildren: null,
    canManageMembers: null,
    canReadRevisions: null,
    canRemoveChildren: null,
    canRename: null,
    canRenameTeamDrive: null,
    canResetTeamDriveRestrictions: null,
    canShare: null,
    canTrashChildren: null,
  },
  colorRgb: null,
  createdTime: null,
  id: null,
  kind: null,
  name: null,
  orgUnitId: null,
  restrictions: {
    adminManagedRestrictions: null,
    copyRequiresWriterPermission: null,
    domainUsersOnly: null,
    downloadRestriction: DOWNLOAD_RESTRICTION,
    sharingFoldersRequiresOrganizerPermission: null,
    teamMembersOnly: null,
  },
  themeId: null,
}

export const DRIVE: Schema = {
  backgroundImageFile: {
    id: null,
    width: null,
    xCoordinate: null,
    yCoordinate: null,
  },
  backgroundImageLink: null,
  capabilities: {
    canAddChildren: null,
    canChangeCopyRequiresWriterPermissionRestriction: null,
    canChangeDomainUsersOnlyRestriction: null,
    canChangeDownloadRestriction: null,
    canChangeDriveBackground: null,
    canChangeDriveMembersOnlyRestriction: null,
    canChangeSharingFoldersRequiresOrganizerPermissionRestriction: null,
    canComment: null,
    canCopy: null,
    canDeleteChildren: null,
    canDeleteDrive: null,
    canDownload: null,
    canEdit: null,
    canListChildren: null,
    canManageMembers: null,
    canReadRevisions: null,
    canRename: null,
    canRenameDrive: null,
    canResetDriveRestrictions: null,
    canShare: null,
    canTrashChildren: null,
  },
  colorRgb: null,
  createdTime: null,
  hidden: null,
  id: null,
  kind: null,
  name: null,
  orgUnitId: null,
  restrictions: {
    adminManagedRestrictions: null,
    copyRequiresWriterPermission: null,
    domainUsersOnly: null,
    downloadRestriction: DOWNLOAD_RESTRICTION,
    driveMembersOnly: null,
    sharingFoldersRequiresOrganizerPermission: null,
  },
  themeId: null,
}

export const CHANGE: Schema = {
  changeType: null,
  drive: DRIVE,
  driveId: null,
  file: FILE,
  fileId: null,
  kind: null,
  removed: null,
  teamDrive: TEAM_DRIVE,
  teamDriveId: null,
  time: null,
  type: null,
}

export const CHANGE_LIST: Schema = {
  changes: CHANGE,
  kind: null,
  newStartPageToken: null,
  nextPageToken: null,
}

export const REVISION: Schema = {
  exportLinks: null,
  id: null,
  keepForever: null,
  kind: null,
  lastModifyingUser: USER,
  md5Checksum: null,
  mimeType: null,
  modifiedTime: null,
  originalFilename: null,
  publishAuto: null,
  published: null,
  publishedLink: null,
  publishedOutsideDomain: null,
  size: null,
}

export const REVISION_LIST: Schema = {
  kind: null,
  nextPageToken: null,
  revisions: REVISION,
}

export const PERMISSION_LIST: Schema = {
  kind: null,
  nextPageToken: null,
  permissions: PERMISSION,
}

export const DRIVE_LIST: Schema = {
  drives: DRIVE,
  kind: null,
  nextPageToken: null,
}

export const ABOUT: Schema = {
  appInstalled: null,
  canCreateDrives: null,
  canCreateTeamDrives: null,
  driveThemes: {
    backgroundImageLink: null,
    colorRgb: null,
    id: null,
  },
  exportFormats: null,
  folderColorPalette: null,
  importFormats: null,
  kind: null,
  maxImportSizes: null,
  maxUploadSize: null,
  storageQuota: {
    limit: null,
    usage: null,
    usageInDrive: null,
    usageInDriveTrash: null,
  },
  teamDriveThemes: {
    backgroundImageLink: null,
    colorRgb: null,
    id: null,
  },
  user: USER,
}

export const START_PAGE_TOKEN: Schema = {
  kind: null,
  startPageToken: null,
}

export const GENERATED_IDS: Schema = {
  ids: null,
  kind: null,
  space: null,
}
