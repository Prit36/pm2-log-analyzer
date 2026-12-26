/** The real parser with a way for the recovery test to interrupt a shard. */
import "../../src/workers/parsers/pm2Worker";

let shard;
self.Worker = class extends Worker {
  constructor(url, options) {
    super(url, options);
    shard = this;
  }
};

const receive = self.onmessage;
self.onmessage = (event) => {
  if (event.data === "failShard") shard.onmessageerror(new MessageEvent("messageerror"));
  else receive(event);
};
