// A test network needs five adjacent ports, including while a validator is
// deliberately offline. Hold a sixth socket as a cross-process reservation.
// The OS releases it even if the test runner crashes.
import { createServer } from 'node:net';
import { once } from 'node:events';

export async function reserveNetwork(slot) {
  // Stay below the usual ephemeral port ranges and away from the demo ports.
  const slots = 2048;
  for (let i = 0; i < slots; i++) {
    const port = 10000 + 6 * ((slot + i) % slots);
    const sockets = [];
    try {
      // Claim the guard first, then check for unrelated listeners before
      // handing the five service ports to the hub and validator processes.
      for (let n = 5; n >= 0; n--) {
        const server = createServer(socket => socket.destroy());
        await once(server.listen(port + n, '127.0.0.1'), 'listening');
        sockets.push(server);
      }
      const guard = sockets.shift();
      return { port, release: () => guard.close() };
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
    } finally {
      for (const socket of sockets) socket.close();
    }
  }
  throw new Error('No free loopback ports for a test network');
}
