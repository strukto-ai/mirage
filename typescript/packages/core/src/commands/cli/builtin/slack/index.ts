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

import { slackAccessor } from '../../../../accessor/slack.ts'
import { SlackConfig } from '../../../../core/slack/config.ts'
import { Argument, CommandSpec } from '../../../spec/types.ts'
import { CLI, CLIHandler } from '../../types.ts'
import { emojiList } from './emoji_list.ts'
import { openConversation } from './open_conversation.ts'
import { listChannels } from './list_channels.ts'
import { scheduleMessage } from './schedule_message.ts'
import { listScheduledMessages } from './list_scheduled_messages.ts'
import { deleteScheduledMessage } from './delete_scheduled_message.ts'
import { listFiles } from './list_files.ts'
import { listMembers } from './list_members.ts'
import { listPins } from './list_pins.ts'
import { memberInfo } from './member_info.ts'
import { pinMessage } from './pin_message.ts'
import { react } from './react.ts'
import { reactions } from './reactions.ts'
import { readMessages } from './read_messages.ts'
import { search } from './search.ts'
import { deleteMessage } from './delete_message.ts'
import { editMessage } from './edit_message.ts'
import { sendMessage } from './send_message.ts'
import { unpinMessage } from './unpin_message.ts'
import { uploadFile } from './upload_file.ts'

// The slack program, spelled with the OpenClaw Slack action vocabulary
// (kebab verbs: send-message, edit-message, delete-message, upload-file,
// read-messages, open-conversation, pin-message, list-pins, member-info,
// emoji-list). search, list-members, list-channels, list-files and the
// scheduled-message verbs are mirage extensions.
// Install with a SlackConfig; two installs are two workspaces.
export const SLACK = new CLI({
  spec: new CommandSpec({
    name: 'slack',
    description: 'Slack Web API client',
    subcommands: [
      new CommandSpec({
        name: 'send-message',
        description: 'Post a message to a channel or thread',
        arguments: [
          new Argument('--channel', { required: true }),
          new Argument('--text', { required: true }),
          new Argument('--thread-ts', { help: 'Reply in this thread' }),
          new Argument('--reply-broadcast', {
            action: 'store_true',
            help: 'Also show the thread reply in the channel',
          }),
        ],
      }),
      new CommandSpec({
        name: 'edit-message',
        description: 'Replace the text of a message',
        arguments: [
          new Argument('--channel', { required: true }),
          new Argument('--ts', { required: true }),
          new Argument('--text', { required: true }),
        ],
      }),
      new CommandSpec({
        name: 'delete-message',
        description: 'Delete a message',
        arguments: [
          new Argument('--channel', { required: true }),
          new Argument('--ts', { required: true }),
        ],
      }),
      new CommandSpec({
        name: 'upload-file',
        description: 'Share a workspace file in a channel or thread',
        arguments: [
          new Argument('--channel', { required: true }),
          new Argument('--file', {
            type: 'path',
            required: true,
            help: 'Workspace file to upload',
          }),
          new Argument('--initial-comment', { help: 'Message posted with the file' }),
          new Argument('--thread-ts', { help: 'Share in this thread' }),
        ],
      }),
      new CommandSpec({
        name: 'read-messages',
        description: 'Read the most recent messages of a channel, DM or thread',
        arguments: [
          new Argument('--channel', {
            required: true,
            help: 'Channel or DM ID, or a user ID for their DM',
          }),
          new Argument('--thread-ts', { help: 'Read this thread' }),
          new Argument('--after', { help: 'Only messages after this ts' }),
          new Argument('--before', { help: 'Only messages before this ts' }),
          new Argument('--limit', { type: 'int', help: 'Max messages (default: 20)' }),
        ],
      }),
      new CommandSpec({
        name: 'open-conversation',
        description: 'Open a DM or group DM',
        arguments: [new Argument('--users', { required: true, help: 'User IDs, comma-separated' })],
      }),
      new CommandSpec({
        name: 'list-channels',
        description: 'List channels, optionally filtered',
        arguments: [
          new Argument('--query', { help: 'Name filter' }),
          new Argument('--types', {
            help: 'Slack conversation types (default: public_channel,private_channel)',
          }),
        ],
      }),
      new CommandSpec({
        name: 'schedule-message',
        description: 'Post a message later',
        arguments: [
          new Argument('--channel', { required: true }),
          new Argument('--text', { required: true }),
          new Argument('--post-at', {
            type: 'int',
            required: true,
            help: 'When to post, in Unix seconds',
          }),
          new Argument('--thread-ts', { help: 'Reply in this thread' }),
        ],
      }),
      new CommandSpec({
        name: 'list-scheduled-messages',
        description: 'List messages waiting to be posted',
        arguments: [new Argument('--channel', { help: 'Only in this channel' })],
      }),
      new CommandSpec({
        name: 'delete-scheduled-message',
        description: 'Cancel a message waiting to be posted',
        arguments: [
          new Argument('--channel', { required: true }),
          new Argument('--id', { required: true, help: 'Scheduled message ID' }),
        ],
      }),
      new CommandSpec({
        name: 'react',
        description: 'Add an emoji reaction to a message',
        arguments: [
          new Argument('--channel', { required: true }),
          new Argument('--ts', { required: true }),
          new Argument('--emoji', { required: true, help: 'Emoji name without colons' }),
        ],
      }),
      new CommandSpec({
        name: 'reactions',
        description: 'List the reactions on a message',
        arguments: [
          new Argument('--channel', { required: true }),
          new Argument('--ts', { required: true }),
        ],
      }),
      new CommandSpec({
        name: 'pin-message',
        description: 'Pin a message to its channel',
        arguments: [
          new Argument('--channel', { required: true }),
          new Argument('--ts', { required: true }),
        ],
      }),
      new CommandSpec({
        name: 'unpin-message',
        description: 'Remove a pin from a message',
        arguments: [
          new Argument('--channel', { required: true }),
          new Argument('--ts', { required: true }),
        ],
      }),
      new CommandSpec({
        name: 'list-pins',
        description: 'List the pinned items of a channel',
        arguments: [new Argument('--channel', { required: true })],
      }),
      new CommandSpec({
        name: 'member-info',
        description: "Fetch one user's profile",
        arguments: [new Argument('--user', { help: 'User ID (default: your own)' })],
      }),
      new CommandSpec({
        name: 'list-members',
        description: 'List workspace members, optionally filtered',
        arguments: [
          new Argument('--query', { help: 'Name or email filter' }),
          new Argument('--channel', { help: "Only this channel's members" }),
        ],
      }),
      new CommandSpec({
        name: 'list-files',
        description: 'List shared files, newest first',
        arguments: [
          new Argument('--channel', { help: 'Only files shared here' }),
          new Argument('--user', { help: 'Only files this user shared' }),
          new Argument('--count', { type: 'int', help: 'Results per page (default 100)' }),
          new Argument('--page', { type: 'int', help: '1-based page number (default 1)' }),
        ],
      }),
      new CommandSpec({ name: 'emoji-list', description: "List the workspace's custom emoji" }),
      new CommandSpec({
        name: 'search',
        description: 'Search messages with Slack query operators',
        arguments: [
          new Argument('--query', {
            required: true,
            help: "Slack search query (supports operators like 'from:@user', 'in:#channel')",
          }),
          new Argument('--count', { type: 'int', help: 'Results per page (1-100, default 20)' }),
          new Argument('--page', { type: 'int', help: '1-based page number (default 1)' }),
        ],
      }),
    ],
  }),
  handlers: {
    'send-message': new CLIHandler({ fn: sendMessage, write: true }),
    'edit-message': new CLIHandler({ fn: editMessage, write: true }),
    'delete-message': new CLIHandler({ fn: deleteMessage, write: true }),
    'upload-file': new CLIHandler({ fn: uploadFile, write: true }),
    'read-messages': new CLIHandler({ fn: readMessages }),
    'open-conversation': new CLIHandler({ fn: openConversation, write: true }),
    'list-channels': new CLIHandler({ fn: listChannels }),
    'schedule-message': new CLIHandler({ fn: scheduleMessage, write: true }),
    'list-scheduled-messages': new CLIHandler({ fn: listScheduledMessages }),
    'delete-scheduled-message': new CLIHandler({ fn: deleteScheduledMessage, write: true }),
    react: new CLIHandler({ fn: react, write: true }),
    reactions: new CLIHandler({ fn: reactions }),
    'pin-message': new CLIHandler({ fn: pinMessage, write: true }),
    'unpin-message': new CLIHandler({ fn: unpinMessage, write: true }),
    'list-pins': new CLIHandler({ fn: listPins }),
    'member-info': new CLIHandler({ fn: memberInfo }),
    'list-members': new CLIHandler({ fn: listMembers }),
    'list-files': new CLIHandler({ fn: listFiles }),
    'emoji-list': new CLIHandler({ fn: emojiList }),
    search: new CLIHandler({ fn: search }),
  },
  configModel: SlackConfig,
  accessor: slackAccessor,
})
