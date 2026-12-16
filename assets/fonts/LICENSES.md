# Bundled fonts

These TrueType files are used on the server only: for video frames and still previews
(`@napi-rs/canvas`) and for the sample planner PDF (`pdfkit`). They are copied unchanged from
the `@expo-google-fonts/*` npm packages so no font is read from the host system.

All four families are licensed under the **SIL Open Font License, Version 1.1** (OFL-1.1). The
full license text and the copyright notice of each family are in the `OFL-*.txt` file next to
the fonts. The OFL allows bundling and redistribution with software; the fonts may not be sold
on their own, and the license text must travel with them.

| Family | Files | Used as (canvas alias) | Copyright | License text | Source package |
|---|---|---|---|---|---|
| DM Sans | `DMSans-Regular.ttf` (400), `DMSans-Medium.ttf` (500), `DMSans-Bold.ttf` (700) | body text, captions (`Studio Sans`) | Copyright 2014 The DM Sans Project Authors (https://github.com/googlefonts/dm-fonts) | `OFL-DMSans.txt` | `@expo-google-fonts/dm-sans` 0.4.2 |
| Space Grotesk | `SpaceGrotesk-Medium.ttf` (500), `SpaceGrotesk-Bold.ttf` (700) | headings (`Studio Display`) | Copyright 2020 The Space Grotesk Project Authors (https://github.com/floriankarsten/space-grotesk) | `OFL-SpaceGrotesk.txt` | `@expo-google-fonts/space-grotesk` 0.4.1 |
| DM Mono | `DMMono-Regular.ttf` (400), `DMMono-Medium.ttf` (500) | labels, codes (`Studio Mono`) | Copyright 2020 The DM Mono Project Authors (https://www.github.com/googlefonts/dm-mono) | `OFL-DMMono.txt` | `@expo-google-fonts/dm-mono` 0.4.2 |
| Caveat | `Caveat-Bold.ttf` (700) | sample handwriting (`Studio Hand`) | Copyright 2014 The Caveat Project Authors (https://github.com/googlefonts/caveat) | `OFL-Caveat.txt` | `@expo-google-fonts/caveat` 0.4.2 |

## SHA-256 of the bundled files

```
b42cc772f3528d9150c29d6051e2ed3fd472ad4e584c73fe1500ee628d6b1ac0  Caveat-Bold.ttf
8055df2253a84993c7f16586fac775f2f7fcf1bfd191fa23bc1058a58969782a  DMMono-Medium.ttf
f98ada968dc3b6b2c08d3f5caaf266977df0bfe0929372b93df5a06cf2ace450  DMMono-Regular.ttf
3764a2ce62fa95596c3315c1a0ca379e7cf827ed397c97fc036925b9b20b74dc  DMSans-Bold.ttf
568dafd2db3728534b42c064e63ed1ff45ec97739bc21e407123dfddcb2ad255  DMSans-Medium.ttf
20ccb90498d8ca511bb0be31a74eccd5f29fbe1161852ef72781b703929e98ec  DMSans-Regular.ttf
8fb63865c6afd083723dc1775548306b7751f20397bebcb79646032c598c81b9  SpaceGrotesk-Bold.ttf
d8135bce6603398f3d0cdb478a018d7fa869b0168d037a9408cad23e030bfa7a  SpaceGrotesk-Medium.ttf
```

## Updating

Copy the same weights from a newer `@expo-google-fonts/<family>` package (the `.ttf` under
`400Regular/`, `500Medium/`, `700Bold/` and the package's `LICENSE_FONT`), keep the file names
above, and update the versions and hashes in this file. The registration list that maps these
files to aliases and weights is `src/server/media/fonts.ts`.
