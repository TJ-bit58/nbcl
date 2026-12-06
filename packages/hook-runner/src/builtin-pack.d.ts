declare module 'nbcl:builtin-pack' {
  import type {
    BehaviorRule,
    ConfigFile,
    EndpointOverlay,
    HostProfile,
    ModelProfile,
    TaskProfile,
  } from '@nbcl/core/runtime';

  export interface BuiltinPackData {
    config: ConfigFile;
    hosts: HostProfile[];
    models: ModelProfile[];
    endpoints: EndpointOverlay[];
    tasks: TaskProfile[];
    rules: BehaviorRule[];
  }

  export const BUILTIN_PACK: BuiltinPackData;
}
