import { sweepJob } from "../index.ts"

export default sweepJob
export const config = { name: "medusa-edge-sweep", schedule: "17 * * * *" }
