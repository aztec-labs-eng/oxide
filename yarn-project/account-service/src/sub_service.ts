import type { Router } from 'express';

/**
 * A pluggable service.
 */
export interface SubService {
  readonly name: string;
  /** The routes this service handles, with paths relative to its mount prefix. */
  getRouter(): Router;
}
