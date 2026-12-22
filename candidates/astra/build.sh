#!/bin/sh
set -eu
blood --version | grep '^blood 0.0.19 ' >/dev/null
blood build world.step --emit cdylib --target wasm32-unknown-unknown -o world.wasm
