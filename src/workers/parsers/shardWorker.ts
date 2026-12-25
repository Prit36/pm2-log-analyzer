import { inOrder, notify, serve } from "../rpc";
import { Shard } from "./shard";

serve(inOrder(new Shard(notify)));
