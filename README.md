# YouTube Likes Migrator

A userscript for exporting, importing, and managing YouTube liked videos and channel subscriptions.

YouTube Likes Migrator helps transfer a collection of liked videos between accounts or sessions using a migration JSON file. It can scan your Liked videos playlist, collect video and channel information, and then process like, unlike, subscribe, and unsubscribe actions through YouTube's web interface.

## Features

- **Liked videos scanning:** Scan videos currently loaded in the Liked videos playlist or perform a full playlist scan.
- **Video search and selection:** Search scanned videos by title, select individual videos, select all matching results, or clear the selection.
- **Migration export:** Export selected videos to a JSON migration file.
- **Uploader and collaborator data:** Automatically collect uploader and collaborator channel information during export where available.
- **Migration import:** Import a supported migration JSON file and merge its videos and channels into the local queue without duplicating existing entries.
- **Individual actions:** Like or unlike individual videos, and subscribe or unsubscribe from individual channels.
- **Bulk actions:** Process queued videos or channels with Like All, Unlike All, Subscribe All, and Unsubscribe All.
- **Sequential processing:** Bulk actions process items one at a time and verify the resulting YouTube state before advancing.
- **Queue controls:** Stop and resume processing, clear completed items, reset individual item statuses, or clear active tasks.
- **Progress persistence:** Save migration data and task progress locally so queued work can continue across YouTube page navigation.
- **Cross-tab coordination:** Synchronise relevant task and migration state between YouTube tabs.

## Installation

### Requirements

- A Chromium-based or Firefox browser.
- [Violentmonkey](https://violentmonkey.github.io/) or [Tampermonkey](https://www.tampermonkey.net/).

### Install

1. Install Violentmonkey or Tampermonkey in your browser.
2. Open the [userscript source](https://raw.githubusercontent.com/PenguinSoupX/youtube-likes-migrator/master/youtube-likes-migrator.user.js).
3. Your userscript manager should detect the script.
4. Choose **Install**.
5. Open or refresh [YouTube](https://www.youtube.com/).

The script includes update metadata, so your userscript manager can check GitHub for newer versions.

## Usage

### Export videos

1. Open YouTube and navigate to **You → Liked videos**.
2. Open the YouTube Likes Migrator panel.
3. Choose **Scan loaded videos** or **Full playlist scan**.
4. Search and select the videos you want to export.
5. Choose **Auto-export selected videos + collaborators (.json)**.
6. Allow pop-ups for YouTube if your browser asks.

The script opens the selected videos as needed to collect available uploader and collaborator information, then creates a migration JSON file.

### Import and migrate

1. Open the **Import / Queue Actions** tab.
2. Choose your migration JSON file.
3. Review the imported video and channel queues.
4. Use the individual action buttons or the bulk controls to like/unlike videos and subscribe/unsubscribe from channels.
5. Use **Stop queue** to pause processing and **Resume queue** to continue.

Bulk operations work sequentially. Keep the YouTube tabs open while a migration is running, and allow pop-ups for YouTube so the script can open the pages required for processing.

## Safety

**This script can change your YouTube account by liking, unliking, subscribing, and unsubscribing.** Review the imported queues and selected items before starting an operation.

Before running a migration:

- Make sure you are signed in to the correct YouTube account.
- Review the videos and channels in the queue.
- Check whether you intend to add or remove likes and subscriptions.
- Keep YouTube tabs open while an operation is running.
- Allow pop-ups for YouTube if bulk processing requires them.
- Use **Stop queue** if you need to pause processing.

The script verifies actions through the YouTube interface, but verification can fail if YouTube changes its interface or does not respond as expected. Check your account after migration rather than assuming every action succeeded.

## Compatibility

This userscript interacts with YouTube's web interface and depends on its page structure, navigation events, buttons, and playlist behaviour. Changes to YouTube may require updates to the script.

The script runs on YouTube pages in browsers supported by Violentmonkey or Tampermonkey. Bulk operations may require pop-ups to be allowed for YouTube.

If something stops working, please report the issue in the repository.

## Repository

[PenguinSoupX/youtube-likes-migrator](https://github.com/PenguinSoupX/youtube-likes-migrator)

## Disclaimer

This is an independent community project and is not affiliated with, endorsed by, or maintained by YouTube or Google.

Use at your own discretion.
