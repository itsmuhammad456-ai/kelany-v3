# PaddleOCR-ONNX models (bundled, like `../tessdata/fast/`)

Server-side OCR runs on these models via `onnxruntime-node`
(`server/services/paddleOcrEngine.ts`, a direct port of RapidOCR's
pipeline). No Python in production. The engine verifies each file's
exact byte size at load (`ONNX_MODEL_SIZES`) and refuses to run on a
mismatched file.

| file | size | sha256 | source |
| --- | --- | --- | --- |
| `det-v3.onnx` | 2,429,873 | `ee40e80071ba3a320d4efda75f3e22047a7d049e9bf7bcaaf9daea23fc21b935` | PP-OCRv3 detection (DBNet), via `monkt/paddleocr-onnx` `detection/v3/det.onnx` |
| `rec-ar.onnx` | 8,978,664 | `7982d371612785238fd99080cff36354deaec84fdc6ff7da9c82af4243fa0c9a` | PP-OCRv3 Arabic recognition (CRNN), via `monkt/paddleocr-onnx` `languages/arabic/rec.onnx` |
| `dict-ar.txt` | 405 | `637c27c88512c22089bef927b34ada08f748dc132ac70facd68d8202384c2726` | Arabic character list for the rec model (161 chars; + `blank` + ` ` = 163 classes), via `monkt/paddleocr-onnx` `languages/arabic/dict.txt` |
| `cls-mobile-v2.onnx` | 585,532 | `e47acedf663230f8863ff1ab0e64dd2d82b838fceb5957146dab185a89d6215c` | Text-line orientation classifier (PP-LCNet mobile v2.0, labels `0`/`180`), from the `rapidocr-onnxruntime` 1.4.4 PyPI wheel — byte-identical to the model used in the 2026-12-04 RapidOCR evaluation. The official PaddleOCR CDN tar for this file is dead (`NoSuchKey`); the `monkt/paddleocr-onnx` textline-orientation model (`PP-LCNet_x1_0`, 6.8 MB) is a different, larger model and was NOT used. |

All four are Apache-2.0 (PaddlePaddle).

## Notes

- The Arabic rec dict has **no `<`** and **no CJK** characters: the MRZ
  band and CJK documents are routed to the Tesseract pool by
  `ocrService.ts` (`recognizeWithEngine`) — see the comment there.
- The cls model only corrects 180-degree flips. Small skew is handled
  by the deskew step in `ocrPreprocess.ts`.
- If the cls file is deleted, the engine still runs (angle
  classification off) and logs a warning.
