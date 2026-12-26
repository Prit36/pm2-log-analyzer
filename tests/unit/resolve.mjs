/** Lets Node import the app's modules, whose imports have no file extension. */
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, next) {
    if (!/^\.\.?\//.test(specifier) || /\.\w+$/.test(specifier)) return next(specifier, context);
    return next(`${specifier}.ts`, context);
  },
});
