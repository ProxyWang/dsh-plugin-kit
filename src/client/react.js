import React from "react";

// Destructured into module-local bindings (instead of re-exporting the import
// bindings) so the bundled call sites stay `h(…)` / `useState(…)` verbatim,
// exactly like the hand-written bundle this replaced.
const { createElement: h, Fragment, createPortal, useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } = React;

export { React, h, Fragment, createPortal, useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo };
