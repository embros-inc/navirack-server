/**
 * Wiring of the Kubernetes engine (ORCHESTRATOR=kubernetes): connection and settings from the environment, the
 * orchestrator, and the agent whose environment-scoped calls go through the cluster API (k8s/agent.ts).
 */
import { readFileSync } from 'node:fs';
import type { Agent } from '../agent.js';
import type { Queryable } from '../db/index.js';
import { KubernetesOrchestrator } from '../orchestrator-kubernetes.js';
import { kubernetesAgent } from './agent.js';
import { KubeClient, loadKubeConnection } from './client.js';
import { loadK8sConfig } from './manifests.js';

export function kubernetesEngine(base: Agent, db: () => Queryable, env: NodeJS.ProcessEnv = process.env) {
  const orch = new KubernetesOrchestrator(new KubeClient(loadKubeConnection(env)), loadK8sConfig(env, (p) => readFileSync(p, 'utf8').trim()));
  return { orch, agent: kubernetesAgent(base, orch, db) };
}
