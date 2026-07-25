import type { Router } from 'express';

/** One of the operator services this process exposes, mounted under `/{name}`. */
export interface SubService {
  readonly name: string;
  /** The routes this service handles, with paths relative to its mount prefix. */
  getRouter(): Router;
}
