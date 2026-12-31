// Stops and starts the localnet's MPC cluster, to simulate one that stops answering.
import { exec } from "child_process";
import { promisify } from "util";

const docker = promisify(exec);
const NODES = "artifacts-arx-node-0-1 artifacts-arx-node-1-1";
const DEALER = "artifacts-arcium-trusted-dealer-1";

/**
 * The trusted dealer, which hands the nodes their shared randomness, restarts with them. When only the nodes
 * restarted, about a third of the restarts left every later computation failing with "Wrong MAC".
 *
 * Async on purpose: blocking Node while Docker stops a node (about 10 s) drops the RPC websocket, and every
 * later transaction then times out waiting for a confirmation it can no longer hear.
 */
export const mpcNodes = {
  stop: async () => void (await docker(`docker stop ${NODES} ${DEALER}`)),
  start: async () => void (await docker(`docker start ${DEALER} && sleep 2 && docker start ${NODES}`)),
};
