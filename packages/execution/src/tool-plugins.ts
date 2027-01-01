import { locationPlugin } from "./location.js";
import { vaultServices, agentServices, platformServices, toolServices, type ArtifactStore, type AttachmentTextReader, type MemoryRetriever, type MemoryStore, type ScopedToolProvider, type ToolProvider } from "@hyperbot/core";
import { pluginService, type activatePlugins, type HyperbotPlugin, type PluginService } from "@hyperbot/runtime";
import { persistenceServices } from "@hyperbot/persistence/ports";
import type { FeatureSwitches } from "@hyperbot/persistence/features";
import type { RuntimeStore } from "@hyperbot/persistence";
import type { ComputerService } from "./computers.js";
import { DesktopTools, type DesktopToolProvider } from "./computer-tools.js";
import { BotCreationTools } from "./bot-creation.js";
import { BotMemorySearch } from "./memory-search.js";
import { AttachmentTools, HandoffTools } from "./task-materials.js";
import { ToolResultPages } from "./tool-results.js";
import { RunProgressTools } from "./run-progress-tool.js";
import { submittedHostTools } from "./submitted-host-tools.js";
import { LocalTextTools, ToolRegistry } from "./tools.js";

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const builtInProviders = new WeakSet<ToolProvider | ScopedToolProvider>();

function builtIn<T extends ToolProvider | ScopedToolProvider>(provider: T): T {
  builtInProviders.add(provider);
  return provider;
}

function validateAttachmentReader(reader?: AttachmentTextReader) {
  if (reader && (typeof reader.supports !== "function" || typeof reader.read !== "function"
    || ![reader.id, reader.version].every((value) => typeof value === "string" && identifier.test(value)))) {
    throw new Error("Attachment reader requires a stable ID, version and supports/read methods");
  }
  return reader;
}

export type DesktopToolFactory = (store: RuntimeStore, computers: ComputerService, artifacts: ArtifactStore) => DesktopToolProvider;
export const executionToolServices = Object.freeze({ desktop: pluginService<DesktopToolFactory>("desktop-tools") });

const createDesktopTools: DesktopToolFactory = (store, computers, artifacts) => builtIn(new DesktopTools(store, computers, artifacts));

export function builtinToolPlugins(features: FeatureSwitches): HyperbotPlugin[] {
  const { local, memorySearch, handoff, botCreation, attachments, attachmentReader } = toolServices;
  const { desktop } = executionToolServices;
  const { store, memories, artifacts } = persistenceServices;
  const plugins: HyperbotPlugin[] = [{
    id: attachments.id, version: "1", requires: [store, artifacts], optional: [attachmentReader], provides: [attachments],
    activate(host) {
      const reader = validateAttachmentReader(host.get(attachmentReader));
      host.provide(attachments, builtIn(new AttachmentTools(host.require(store), host.require(artifacts), reader)));
    },
  }];
  plugins.push({
    id: "tool-result-pages", version: "1", requires: [store], contributes: [toolServices.scoped],
    activate(host) { host.contribute(toolServices.scoped, new ToolResultPages(host.require(store))); },
  });
  if (features.enabled("local-tools")) plugins.push(locationPlugin, {
    id: local.id, version: "1", provides: [local],
    activate(host) { host.provide(local, builtIn(new LocalTextTools())); },
  });
  if (features.enabled("bot-memory")) plugins.push({
    id: memorySearch.id, version: "1", requires: [store, memories, agentServices.memoryRecall], provides: [memorySearch],
    activate(host) {
      const search = new BotMemorySearch(host.require(store), host.require(memories), host.require(agentServices.memoryRecall));
      host.provide(memorySearch, builtIn(search));
    },
  });
  if (features.privateMessaging) plugins.push({
    id: handoff.id, version: "1", requires: [store], provides: [handoff],
    activate(host) { host.provide(handoff, builtIn(new HandoffTools(host.require(store)))); },
  });
  if (features.enabled("bot-creation")) plugins.push({
    id: botCreation.id, version: "1", requires: [store], provides: [botCreation],
    activate(host) { host.provide(botCreation, builtIn(new BotCreationTools(host.require(store)))); },
  });
  if (features.enabled("desktop-cua")) plugins.push({
    id: desktop.id, version: "1", optional: [platformServices.computerShell, vaultServices.secrets], provides: [desktop],
    activate(host) {
      const shell = host.get(platformServices.computerShell);
      const vault = host.get(vaultServices.secrets);
      host.provide(desktop, shell || vault?.previewLogin
        ? (store, computers, artifacts) => builtIn(new DesktopTools(store, computers, artifacts, shell, vault))
        : createDesktopTools);
    },
  });
  return plugins;
}

export interface ProfileToolProviders {
  local?: ToolProvider;
  memorySearch?: ScopedToolProvider;
  handoff?: ScopedToolProvider;
  botCreation?: ScopedToolProvider;
  attachments?: ScopedToolProvider;
  desktop?: DesktopToolFactory;
}

export interface RunToolOptions {
  profileToolProviders?: ProfileToolProviders;
  localTools?: ToolProvider;
  toolProviders?: readonly ToolProvider[];
  scopedToolProviders?: readonly ScopedToolProvider[];
  toolProviderBindings?: ReadonlyMap<ToolProvider | ScopedToolProvider, string>;
  connectorToolBinding?: string;
  desktopManagerBinding?: string;
  attachmentTextReader?: AttachmentTextReader;
  tools?: ToolRegistry;
}

export function toolsFromPlugins(host: Awaited<ReturnType<typeof activatePlugins>>, { profile = false } = {}): RunToolOptions {
  const bindings = new Map<ToolProvider | ScopedToolProvider, string>();
  const identities = new Set<string>();
  const providers = new Set<ToolProvider | ScopedToolProvider>();

  function bind<T extends ToolProvider | ScopedToolProvider>(provider: T, owner: Readonly<{ id: string; version: string }>, native = false): T {
    if (!provider || typeof provider.definitions !== "function" || typeof provider.execute !== "function") {
      throw new Error(`Invalid tool provider in plugin ${owner.id}`);
    }
    const identity = provider.implementation;
    if (identity && ![identity.id, identity.version].every((value) => typeof value === "string" && identifier.test(value))) {
      throw new Error("Versioned tool providers require a stable ID and version");
    }
    if (identity && identities.has(identity.id)) throw new Error(`Duplicate tool provider ID: ${identity.id}`);
    if (identity) identities.add(identity.id);
    if (providers.has(provider)) throw new Error(`Duplicate tool provider object in plugin ${owner.id}`);
    providers.add(provider);
    // The bundled providers retain their existing contract and durable binding.
    if (!native) bindings.set(provider, JSON.stringify(identity
      ? ["plugin-tool", owner.id, identity.id, identity.version]
      : ["plugin", owner.id, owner.version]));
    return provider;
  }

  function single<T extends ToolProvider | ScopedToolProvider>(service: PluginService<T>) {
    const value = host.get(service);
    const owner = host.provider(service);
    return value && owner ? bind(value, owner, owner.id === service.id && owner.version === "1" && builtInProviders.has(value)) : undefined;
  }
  const local = single(toolServices.local);
  const desktop = host.get(executionToolServices.desktop);
  const desktopOwner = host.provider(executionToolServices.desktop);
  if (desktopOwner && typeof desktop !== "function") throw new Error("Desktop tools require a provider factory");
  const desktopFactory: DesktopToolFactory | undefined = desktop && desktopOwner ? (store, computers, artifacts) => {
    const provider = desktop(store, computers, artifacts);
    for (const method of ["available", "bindRun", "requireCompatibleRun", "verifyRun", "prepare"] as const) {
      if (typeof provider?.[method] !== "function") throw new Error(`Desktop tool provider requires ${method}`);
    }
    return bind(provider, desktopOwner, builtInProviders.has(provider) && desktopOwner.id === executionToolServices.desktop.id
      && desktopOwner.version === "1");
  } : undefined;
  return {
    ...(profile ? { profileToolProviders: {
      local, memorySearch: single(toolServices.memorySearch), handoff: single(toolServices.handoff), botCreation: single(toolServices.botCreation), attachments: single(toolServices.attachments),
      desktop: desktopFactory,
    } } : { localTools: local, attachmentTextReader: validateAttachmentReader(host.get(toolServices.attachmentReader)) }),
    toolProviders: host.collect(toolServices.registered).map(({ value, owner }) => bind(value, owner)),
    scopedToolProviders: host.collect(toolServices.scoped).map(({ value, owner }) => bind(value, owner)),
    toolProviderBindings: bindings,
  };
}

export function createRunTools({ store, memories, retriever, artifacts, computers, connector }: {
  store: RuntimeStore; memories: MemoryStore; retriever: MemoryRetriever; artifacts: ArtifactStore; computers?: ComputerService; connector?: ScopedToolProvider;
}, { profileToolProviders, localTools, toolProviders = [], scopedToolProviders = [], toolProviderBindings,
  attachmentTextReader, connectorToolBinding, desktopManagerBinding, tools }: RunToolOptions) {
  if (tools) return { registry: tools, desktopTools: undefined, desktopBinding: null };
  const { features } = store;
  const selected = profileToolProviders ?? {
    local: localTools ?? new LocalTextTools(),
    memorySearch: features.enabled("bot-memory") ? new BotMemorySearch(store, memories, retriever) : undefined,
    handoff: features.privateMessaging ? new HandoffTools(store) : undefined,
    botCreation: features.enabled("bot-creation") ? new BotCreationTools(store) : undefined,
    attachments: new AttachmentTools(store, artifacts, attachmentTextReader),
    desktop: createDesktopTools,
  };
  const desktopTools = computers && selected.desktop?.(store, computers, artifacts);
  const bindings = new Map(toolProviderBindings);
  const submitted = store.hostSubmittedTools && submittedHostTools(store.hostSubmittedTools.bind(store));
  if (submitted) bindings.set(submitted, "hyperbot:submitted-host-tools:v1");
  if (connector && connectorToolBinding) bindings.set(connector, connectorToolBinding);
  if (desktopTools && desktopManagerBinding) {
    bindings.set(desktopTools, JSON.stringify([desktopManagerBinding, bindings.get(desktopTools) ?? null]));
  }
  const enabledLocal = features.enabled("local-tools");
  const registry = new ToolRegistry([
    ...(enabledLocal ? [selected.local, ...toolProviders] : []),
    desktopTools,
  ].filter((provider) => provider !== undefined), [
    features.enabled("bot-memory") ? selected.memorySearch : undefined,
    features.privateMessaging ? selected.handoff : undefined,
    features.enabled("bot-creation") ? selected.botCreation : undefined, selected.attachments, features.enabled("bot-creation") && features.enabled("bundled-tools") ? new RunProgressTools(store) : undefined, connector, submitted,
    ...(enabledLocal ? scopedToolProviders : []),
  ].filter((provider) => provider !== undefined), bindings, connector);
  return { registry, desktopTools, desktopBinding: (desktopTools && bindings.get(desktopTools)) ?? null };
}
