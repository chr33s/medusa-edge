import { onEvent, EVENTS } from "../index.ts"

export default onEvent
export const config = { event: EVENTS, context: { subscriberId: "medusa-edge-catalog" } }
