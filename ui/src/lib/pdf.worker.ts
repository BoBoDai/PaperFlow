/**
 * Module worker wrapper for PDF.js so `Promise.withResolvers` is polyfilled
 * inside the worker realm before `pdf.worker.min.mjs` evaluates.
 */

import './polyfills';
import 'pdfjs-dist/legacy/build/pdf.worker.min.mjs';
