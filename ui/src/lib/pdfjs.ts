import './polyfills';

import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from './pdf.worker?worker&url';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

export { pdfjs };

export const PDF_DOCUMENT_OPTIONS = {
  cMapUrl: '/cmaps/',
  cMapPacked: true,
  standardFontDataUrl: '/standard_fonts/',
} as const;
