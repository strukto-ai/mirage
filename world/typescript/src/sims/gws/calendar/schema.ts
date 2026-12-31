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

// The fields each Calendar v3 resource has, which a `fields` selection is
// checked against: the Calendar API discovery document (revision 20261216),
// every property of each schema the sim serves and of the schemas they reach.

export const ACL_RULE: Schema = {
  etag: null,
  id: null,
  kind: null,
  role: null,
  scope: { type: null, value: null },
}

export const ACL: Schema = {
  etag: null,
  items: ACL_RULE,
  kind: null,
  nextPageToken: null,
  nextSyncToken: null,
}

const CONFERENCE_PROPERTIES: Schema = {
  allowedConferenceSolutionTypes: null,
}

const EVENT_LABEL: Schema = {
  backgroundColor: null,
  id: null,
  name: null,
}

const LABEL_PROPERTIES: Schema = {
  eventLabels: EVENT_LABEL,
}

export const CALENDAR: Schema = {
  autoAcceptInvitations: null,
  conferenceProperties: CONFERENCE_PROPERTIES,
  dataOwner: null,
  description: null,
  etag: null,
  id: null,
  kind: null,
  labelProperties: LABEL_PROPERTIES,
  location: null,
  summary: null,
  timeZone: null,
  workingHours: {
    availableTimes: { dayOfWeek: null, periodEnd: null, periodStart: null },
    workingHoursEnabled: null,
  },
}

const EVENT_REMINDER: Schema = {
  method: null,
  minutes: null,
}

const CALENDAR_NOTIFICATION: Schema = {
  method: null,
  type: null,
}

export const CALENDAR_LIST_ENTRY: Schema = {
  accessRole: null,
  autoAcceptInvitations: null,
  backgroundColor: null,
  colorId: null,
  conferenceProperties: CONFERENCE_PROPERTIES,
  dataOwner: null,
  defaultReminders: EVENT_REMINDER,
  deleted: null,
  description: null,
  etag: null,
  foregroundColor: null,
  hidden: null,
  id: null,
  kind: null,
  location: null,
  notificationSettings: { notifications: CALENDAR_NOTIFICATION },
  primary: null,
  selected: null,
  summary: null,
  summaryOverride: null,
  timeZone: null,
}

export const CALENDAR_LIST: Schema = {
  etag: null,
  items: CALENDAR_LIST_ENTRY,
  kind: null,
  nextPageToken: null,
  nextSyncToken: null,
}

const COLOR_DEFINITION: Schema = {
  background: null,
  foreground: null,
}

export const COLORS: Schema = {
  calendar: { '*': COLOR_DEFINITION },
  event: { '*': COLOR_DEFINITION },
  kind: null,
  updated: null,
}

const EVENT_ATTACHMENT: Schema = {
  fileId: null,
  fileUrl: null,
  iconLink: null,
  mimeType: null,
  title: null,
}

const EVENT_ATTENDEE: Schema = {
  additionalGuests: null,
  asyncOperation: null,
  comment: null,
  displayName: null,
  email: null,
  id: null,
  optional: null,
  organizer: null,
  resource: null,
  responseStatus: null,
  self: null,
}

const EVENT_BIRTHDAY_PROPERTIES: Schema = {
  contact: null,
  customTypeName: null,
  type: null,
}

const CONFERENCE_SOLUTION_KEY: Schema = {
  type: null,
}

const CONFERENCE_SOLUTION: Schema = {
  iconUri: null,
  key: CONFERENCE_SOLUTION_KEY,
  name: null,
}

const CONFERENCE_REQUEST_STATUS: Schema = {
  statusCode: null,
}

const CREATE_CONFERENCE_REQUEST: Schema = {
  conferenceSolutionKey: CONFERENCE_SOLUTION_KEY,
  requestId: null,
  status: CONFERENCE_REQUEST_STATUS,
}

const ENTRY_POINT: Schema = {
  accessCode: null,
  entryPointFeatures: null,
  entryPointType: null,
  label: null,
  meetingCode: null,
  passcode: null,
  password: null,
  pin: null,
  regionCode: null,
  uri: null,
}

const CONFERENCE_PARAMETERS_ADD_ON_PARAMETERS: Schema = {
  parameters: 'keys',
}

const CONFERENCE_PARAMETERS: Schema = {
  addOnParameters: CONFERENCE_PARAMETERS_ADD_ON_PARAMETERS,
}

const CONFERENCE_DATA: Schema = {
  conferenceId: null,
  conferenceSolution: CONFERENCE_SOLUTION,
  createRequest: CREATE_CONFERENCE_REQUEST,
  entryPoints: ENTRY_POINT,
  notes: null,
  parameters: CONFERENCE_PARAMETERS,
  signature: null,
}

const EVENT_DATE_TIME: Schema = {
  date: null,
  dateTime: null,
  timeZone: null,
}

const EVENT_FOCUS_TIME_PROPERTIES: Schema = {
  autoDeclineMode: null,
  chatStatus: null,
  declineMessage: null,
}

const EVENT_OUT_OF_OFFICE_PROPERTIES: Schema = {
  autoDeclineMode: null,
  declineMessage: null,
}

const EVENT_WORKING_LOCATION_PROPERTIES: Schema = {
  customLocation: { label: null },
  homeOffice: null,
  officeLocation: {
    buildingId: null,
    deskId: null,
    floorId: null,
    floorSectionId: null,
    label: null,
  },
  type: null,
}

export const EVENT: Schema = {
  anyoneCanAddSelf: null,
  attachments: EVENT_ATTACHMENT,
  attendees: EVENT_ATTENDEE,
  attendeesOmitted: null,
  birthdayProperties: EVENT_BIRTHDAY_PROPERTIES,
  colorId: null,
  conferenceData: CONFERENCE_DATA,
  created: null,
  creator: { displayName: null, email: null, id: null, self: null },
  description: null,
  end: EVENT_DATE_TIME,
  endTimeUnspecified: null,
  etag: null,
  eventLabelId: null,
  eventType: null,
  extendedProperties: { private: 'keys', shared: 'keys' },
  focusTimeProperties: EVENT_FOCUS_TIME_PROPERTIES,
  gadget: {
    display: null,
    height: null,
    iconLink: null,
    link: null,
    preferences: 'keys',
    title: null,
    type: null,
    width: null,
  },
  guestsCanInviteOthers: null,
  guestsCanModify: null,
  guestsCanSeeOtherGuests: null,
  hangoutLink: null,
  htmlLink: null,
  iCalUID: null,
  id: null,
  kind: null,
  location: null,
  locked: null,
  organizer: { displayName: null, email: null, id: null, self: null },
  originalStartTime: EVENT_DATE_TIME,
  outOfOfficeProperties: EVENT_OUT_OF_OFFICE_PROPERTIES,
  privateCopy: null,
  recurrence: null,
  recurringEventId: null,
  reminders: { overrides: EVENT_REMINDER, useDefault: null },
  sequence: null,
  source: { title: null, url: null },
  start: EVENT_DATE_TIME,
  status: null,
  summary: null,
  transparency: null,
  updated: null,
  visibility: null,
  workingLocationProperties: EVENT_WORKING_LOCATION_PROPERTIES,
}

export const EVENTS: Schema = {
  accessRole: null,
  defaultReminders: EVENT_REMINDER,
  description: null,
  etag: null,
  items: EVENT,
  kind: null,
  nextPageToken: null,
  nextSyncToken: null,
  summary: null,
  timeZone: null,
  updated: null,
}

const ERROR: Schema = {
  domain: null,
  reason: null,
}

const FREE_BUSY_CALENDAR: Schema = {
  busy: { end: null, start: null },
  errors: ERROR,
}

const FREE_BUSY_GROUP: Schema = {
  calendars: null,
  errors: ERROR,
}

export const FREE_BUSY_RESPONSE: Schema = {
  calendars: { '*': FREE_BUSY_CALENDAR },
  groups: { '*': FREE_BUSY_GROUP },
  kind: null,
  timeMax: null,
  timeMin: null,
}

export const SETTING: Schema = {
  etag: null,
  id: null,
  kind: null,
  value: null,
}

export const SETTINGS: Schema = {
  etag: null,
  items: SETTING,
  kind: null,
  nextPageToken: null,
  nextSyncToken: null,
}
