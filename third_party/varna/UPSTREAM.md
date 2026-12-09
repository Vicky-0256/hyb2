# VARNA upstream

- Source: https://github.com/yannponty/VARNA, `master` at commit `85a3ddccfb` (2023-11-30)
- Version: 3.9 (`VARNAConfig.MAJOR_VERSION` and `MINOR_VERSION`)
- Licence: GPL-3.0 (see `LICENSE`)
- Imported into Hyb2 on 2024-10-11 (commit `9a38875`), and moved from `VARNA/` to `third_party/varna/` in 2026-11.

Hyb2 changes two files of VARNA (2026-12-08) so that the window `VARNAcmd` opens without `-o` lists and shows only the structures it was given; upstream lists them after VARNA's two demo structures and leaves a demo selected. `VARNAcmd` creates the window with `new VARNAGUI(false)`, a constructor that leaves the demos out, and `VARNAGUI.addRNA` selects the structure it adds. VARNA started on its own still opens with the demos. Otherwise the source here matches upstream, except that six files in `src/fr/orsay/lri/varna/models/export/` (`Backbone*Command.java`, `Base*Command.java`, `BasePair*Command.java`) are re-encoded from ISO-8859-1 to UTF-8; their text is the same.

`build/jar/VARNA.jar` and `build/jar/VARNAcmd.jar` are built from this source with `ant jar` (Apache Ant 1.9.4, OpenJDK 1.8.0_412); for Hyb2's change, the eleven `VARNAGUI` and `VARNAcmd` classes were then recompiled from `VARNAGUI.java` and `VARNAcmd.java` (`javac --release 8 -g`, Temurin 21.0.13.1) and replaced in both jars. The original `bin/` scripts drew structures with `VARNAcmd.jar` until November 2026. The desktop app ships `VARNA.jar` and this `LICENSE` in its runtime, with a Java runtime to run it. Its Structure page shows the drawing `VARNAcmd` writes, as the original `plot_VARNA` did, and its **Open in VARNA** runs `VARNAcmd` as `plot_VARNA -0 1` did, which opens VARNA's window.
