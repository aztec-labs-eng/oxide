import { GetSecretValueCommand, type SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DeleteParameterCommand, GetParameterCommand, PutParameterCommand, type SSMClient } from '@aws-sdk/client-ssm';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** One SSM parameter as the store keeps it. */
interface StoredParameter {
  value: string;
  type: string;
}

/** The on-disk shape of a rehearsal store and of a committed fixture. */
interface RehearsalStoreFile {
  parameters: Record<string, StoredParameter>;
  secrets: Record<string, string>;
}

/**
 * A file-backed stand-in for SSM Parameter Store and Secrets Manager. `VersionState` and `DeploymentEnvState`
 * send the same command objects to it that they send to the AWS clients, so every deploy read and write runs
 * through the code path a live run uses, and the file holds what SSM would hold. Every write is persisted with an
 * atomic replace before it is acknowledged, so a rehearsal that dies between two writes leaves the store in the
 * state the acknowledged writes produced. Nothing locks the file: two processes on one store overwrite each other's
 * writes, and a rehearsal accepts that risk because it runs one CLI at a time.
 */
export class RehearsalStore {
  private readonly file: RehearsalStoreFile;

  private constructor(
    readonly path: string,
    file: RehearsalStoreFile,
  ) {
    this.file = file;
  }

  /** Open an existing store file. */
  static open(path: string): RehearsalStore {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<RehearsalStoreFile>;
    return new RehearsalStore(path, { parameters: parsed.parameters ?? {}, secrets: parsed.secrets ?? {} });
  }

  /** Copy a fixture into a new store file and open the copy. The fixture file is never written. */
  static fromFixture(fixturePath: string, storePath: string): RehearsalStore {
    if (existsSync(storePath)) {
      throw new Error(`rehearsal store ${storePath} already exists; open it or choose another path.`);
    }
    mkdirSync(dirname(storePath), { recursive: true });
    copyFileSync(fixturePath, storePath);
    return RehearsalStore.open(storePath);
  }

  getParameter(name: string): StoredParameter | undefined {
    return this.file.parameters[name];
  }

  setParameter(name: string, value: string, type = 'String'): void {
    this.file.parameters[name] = { value, type };
    this.persist();
  }

  getSecret(id: string): string | undefined {
    return this.file.secrets[id];
  }

  setSecret(id: string, value: string): void {
    this.file.secrets[id] = value;
    this.persist();
  }

  /** A client the state classes accept in place of an `SSMClient`. */
  ssmClient(): SSMClient {
    const send = (cmd: unknown): Promise<unknown> => {
      if (cmd instanceof GetParameterCommand) {
        const entry = this.getParameter(cmd.input.Name!);
        if (!entry) {
          return Promise.reject(named('ParameterNotFound', `no such parameter ${cmd.input.Name}`));
        }
        return Promise.resolve({ Parameter: { Value: entry.value } });
      }
      if (cmd instanceof PutParameterCommand) {
        const name = cmd.input.Name!;
        if (cmd.input.Overwrite === false && this.getParameter(name)) {
          return Promise.reject(named('ParameterAlreadyExists', `${name} already exists`));
        }
        this.setParameter(name, cmd.input.Value!, cmd.input.Type ?? 'String');
        return Promise.resolve({});
      }
      if (cmd instanceof DeleteParameterCommand) {
        const name = cmd.input.Name!;
        if (!this.getParameter(name)) {
          return Promise.reject(named('ParameterNotFound', `no such parameter ${name}`));
        }
        delete this.file.parameters[name];
        this.persist();
        return Promise.resolve({});
      }
      return Promise.reject(new Error(`rehearsal store: unsupported SSM command ${(cmd as object).constructor.name}`));
    };
    return { send } as unknown as SSMClient;
  }

  /** A client the state classes accept in place of a `SecretsManagerClient`. */
  secretsClient(): SecretsManagerClient {
    const send = (cmd: unknown): Promise<unknown> => {
      if (cmd instanceof GetSecretValueCommand) {
        const value = this.getSecret(cmd.input.SecretId!);
        if (value === undefined) {
          return Promise.reject(named('ResourceNotFoundException', `no such secret ${cmd.input.SecretId}`));
        }
        return Promise.resolve({ SecretString: value });
      }
      return Promise.reject(
        new Error(`rehearsal store: unsupported Secrets Manager command ${(cmd as object).constructor.name}`),
      );
    };
    return { send } as unknown as SecretsManagerClient;
  }

  private persist(): void {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.file, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}

function named(name: string, message: string): Error {
  const err = new Error(message);
  err.name = name;
  return err;
}
