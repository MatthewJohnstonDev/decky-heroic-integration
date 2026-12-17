/// <reference lib="es2021.weakref" />

export function findOwnerWithDescriptor(
  obj: object,
  prop: string,
): { owner: object; descriptor: PropertyDescriptor } | null {
  let cur: object | null = obj;
  while (cur && cur !== Object.prototype) {
    const desc = Object.getOwnPropertyDescriptor(cur, prop);
    if (desc) return { owner: cur, descriptor: desc };
    cur = Object.getPrototypeOf(cur);
  }
  return null;
}

type Method = (this: any, ...args: any[]) => any;

// Steam exposes some subsystems through getters that throw during startup.
// A failed lookup must not abandon hooks already installed on other objects.
export function optionalHostObject<T extends object>(
  read: () => T | undefined,
): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

// If another plugin wraps us later, leave its wrapper in place. Our captured
// function becomes a transparent pass-through, even after another plugin boot.
export function safeWrapMethod(
  obj: object | null | undefined,
  prop: string,
  makeWrapper: (orig: Method) => Method,
): (() => void) | null {
  if (!obj) return null;
  try {
    const rec = obj as Record<string, unknown>;
    const orig = rec[prop];
    const desc = Object.getOwnPropertyDescriptor(obj, prop);
    const inherited = !desc ? findOwnerWithDescriptor(obj, prop)?.descriptor : undefined;
    if (
      typeof orig !== "function" ||
      (desc && !desc.writable && !desc.set) ||
      (!desc && inherited && !inherited.writable && !inherited.set) ||
      Object.isFrozen(obj)
    )
      return null;
    const patched = makeWrapper(orig as Method);
    let active = true;
    function wrapper(this: unknown, ...args: unknown[]) {
      return (active ? patched : (orig as Method)).apply(this, args);
    }
    rec[prop] = wrapper;
    if (rec[prop] !== wrapper) {
      active = false;
      return null;
    }
    const useSetter = Boolean(desc || inherited?.set);
    return () => {
      active = false;
      try {
        if (rec[prop] !== wrapper) return;
        if (useSetter) rec[prop] = orig;
        else delete rec[prop];
      } catch {
        // Steam may have frozen the object since installation.
      }
    };
  } catch {
    return null;
  }
}

// Cleanup closures capture their routes. Keep them behind weak keys so Steam
// can discard old trees, while still restoring every live route on unload.
export class RoutePatches {
  private cleanups = new WeakMap<object, () => void>();
  private routes = new Set<WeakRef<object>>();
  private retired = new FinalizationRegistry<WeakRef<object>>((ref) =>
    this.routes.delete(ref),
  );

  has(route: object) {
    return this.cleanups.has(route);
  }

  set(route: object, remove: () => void) {
    const ref = new WeakRef(route);
    this.cleanups.set(route, remove);
    this.routes.add(ref);
    this.retired.register(route, ref, ref);
  }

  clear() {
    for (const ref of this.routes) {
      this.retired.unregister(ref);
      const route = ref.deref();
      if (route) {
        try {
          this.cleanups.get(route)?.();
        } catch {
          // Isolate route teardown errors so remaining patches still detach.
        }
        this.cleanups.delete(route);
      }
    }
    this.routes.clear();
  }
}
