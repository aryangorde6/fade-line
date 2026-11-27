// Kafka connection from environment variables. Locally they come from .env;
// on Condense they are set on the deployment. Values are never logged.
import { existsSync } from 'node:fs';
import { Kafka, logLevel } from 'kafkajs';

if (existsSync('.env')) process.loadEnvFile('.env');

function need(name) {
  const v = process.env[name];
  if (!v) throw new Error(`missing environment variable ${name}`);
  return v;
}

// Every topic and consumer group must start with the team prefix.
export const prefixed = (name) => need('TOPIC_PREFIX') + name;

export const TOPICS = {
  raw: prefixed('ais140.raw.v1'),
  events: prefixed('events.v1'),
  zoned: prefixed('zoned.v1'),
  dlq: prefixed('dlq.v1'),
  state: prefixed('brake.state.v1'),
  fleetAlerts: prefixed('alerts.fleet.v1'),
  policeAlerts: prefixed('alerts.police.v1'),
};

export function kafka(clientId) {
  return new Kafka({
    clientId: prefixed(clientId),
    brokers: need('KAFKA_BROKERS').split(',').map((s) => s.trim()),
    ssl: process.env.KAFKA_SSL === 'true',
    sasl: { mechanism: need('KAFKA_SASL_MECHANISM'), username: need('KAFKA_USERNAME'), password: need('KAFKA_PASSWORD') },
    logLevel: logLevel.WARN,
    retry: { retries: 10 }, // shared sandbox, no uptime guarantee
  });
}
