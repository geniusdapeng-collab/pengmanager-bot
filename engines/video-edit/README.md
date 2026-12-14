# Included WorkLoom video components

This distribution includes the reusable editing packages, connector sources, fonts and model tokenizer under this directory. See [NOTICE](NOTICE) and [LICENSE](LICENSE) for the upstream source and terms. The upstream desktop, private accounts, working media and model credentials are deployment-specific. The included post-production CLI accepts verified input files through the main project's documented entry point.

## Local editing and verification

The bundled editor preserves explicit cuts, checks protected speech and action ranges, and uses cumulative frame boundaries for short edits. A video asset with an explicit `expectedFrames` contract must also match the measured track clocks. Duration-only contracts keep their existing tolerance. Fixed subtitles and danmaku use the canvas size limits.

After post-production passes, the CLI summary and media job receipt expose `review.items` and `review.warnings`. Open the local `.review.html` next to the exact MP4 for a variant or clean master. Keep both files together. If the cut record is incomplete, only the full video can be played. The review page is ancillary and does not trigger new production, publication or payment. The final-only publishing package stays separate.

These changes adapt the public editing subset from WorkLoom-video-edit through revision `86701cfd0a982e19c4c05abc50d326f20e739066`. The separate generation runtime, provider permissions and cover corpus remain deployment-specific.
