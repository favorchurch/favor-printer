# Changelog

Entries for the next release go under **Unreleased**. When a release is cut, move them under a heading for that
version. [RELEASING.md](RELEASING.md) says where the entries are pasted.

## Unreleased

## 0.3.5

### Changed

- Hosts now follow the RSVP admin cut option automatically. When RSVP's cut setting for a printer changes, the app
  sends the matching mode to the printer and saves it, without calibrating or feeding a label. The app reads the
  setting when it reconnects to RSVP, when the setup window opens, and every five minutes. A send is never made
  during a label or Set up printer, and a failed send is tried again at the next read. Printing is not blocked.
  Older RSVP versions that do not send the setting change nothing.

## 0.3.4

### Changed

- Set up printer sets tear-off mode unless cutter mode is chosen. The tray menu asks **Cut labels automatically?**
  with No as the default. The window's confirm step has the same choice as a checkbox, unchecked by default. The last
  choice is kept for this laptop.
- Printers set up before this release keep cutting until Set up printer is run again with tear-off mode chosen (or,
  once available, the RSVP admin option is set).
