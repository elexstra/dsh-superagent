/**
 * Sessions module entry (split). Implementation lives in ./sessions/*.
 */
export type { SessionsHost, MainSessionPreset, MainPresetMigration } from './sessions/shared.ts'
export {
  DEFAULT_MAIN_SESSION_TITLE,
  mainSessionTitle,
  WORKER_PRESET,
  ROUTER_PRESET,
  REVIEW_PRESET,
  voicePreset,
  maintenancePreset,
  REVIEW_JUDGE_TOOLS,
  REVIEW_DISPATCH_TOOLS,
  REVIEW_TOOLS,
  MAIN_SESSION_TOOLS,
  REVIEW_SESSION_TOOLS,
  SWARM_SESSION_TOOLS,
  TIMELINE_TOOLS,
  SESSION_SCOPED_TOOLS,
  FRONT_SESSION_TOOLS,
  reviewPrompt,
} from './sessions/shared.ts'
export { Sessions } from './sessions/manager.ts'
