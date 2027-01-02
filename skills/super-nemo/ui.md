# SUPER-NEMO: UI changes (all modes)

Goal: the changed screens are looked at, not inferred from source or unit tests, and the user can compare before and after.

- Design work (a new or redesigned screen, component, motion or visual style) first follows `skill://design-inspiration`: look at real examples, keep the research in `docs/design-research/`, and build only what the owner decided there.
- Load a fitting installed UI skill first (for example `impeccable`, `better-interface` or `design-taste-frontend`) and read earlier screenshots, designs and user feedback.
- **Before**: capture the actual state before anyone changes it, including the user's uncommitted work; clean HEAD is not a substitute. If you missed it, rebuild that state safely elsewhere. A new screen has no before image.
- **After**: once the change is finished, exercise every changed surface yourself and capture it with the same flow, viewport and safe data. Open each image and check that it shows what its label says.
- **Coverage**: a substantial change needs before/after per supported affected platform: web one desktop and one mobile viewport where supported, native one simulator or device per platform. A small change needs only the affected surface. No matrices or unchanged screens.
- Keep images in existing evidence storage (`$SN`), not in new tracked folders. Report a missing skill, platform, runtime or baseline as a limit; never invent evidence or claim coverage you do not have.

**CRITICAL** also: before dispatching the implementer, the orchestrator identifies the supported affected platforms and plans a safely obtainable baseline capture. It captures the after images itself, only after source and tests are integrated (`skill://super-nemo/critical/evidence.md`), and opens each image to confirm it shows the labelled state before handing it to reviewers. The baseline capture is the only exception to that timing. Report unavailable skills, artifacts, platforms, runtimes or baseline access as limits.

## In the PR

Embed labeled Before/After images with platform and viewport, through an attachment mechanism the destination approves and reviewers can open; a local path is not evidence. Leave out secrets and private user data. Upload only with permission and never loosen tool permissions for it; without permission, publication stays pending. These rules grant no upload or publication authority.
