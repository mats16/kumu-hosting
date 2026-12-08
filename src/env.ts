export type AppBindings = { [K in keyof Env]: Env[K] extends string ? string : Env[K] } & {
  BETTER_AUTH_SECRET: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
};
export type Principal = { id: string; kind: 'session' | 'api-key' | 'oauth' };
export type AppEnv = { Bindings: AppBindings; Variables: { principal: Principal } };
