/**
 * Preload script: the only bridge between the sandboxed renderer and main.
 * It exposes `window.noteTaker` (type `NoteTakerApi`) and nothing else.
 */
import { contextBridge, ipcRenderer } from 'electron';
import { createApi } from './api';

contextBridge.exposeInMainWorld('noteTaker', createApi(ipcRenderer));
