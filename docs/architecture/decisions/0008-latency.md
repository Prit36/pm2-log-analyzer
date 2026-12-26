# 8. Keep the latency definitions of each log format

Both parsers use the bucket math and display bin edges in `request-core`. Changing the
aggregation rules would change existing reports.

- PM2 takes the value at the zero-based rank `floor(q * (n - 1))` over positive durations.
  Two distinct positive samples give the first bucket even at p95.
- Nginx accepts zero as a measured duration, distinguishes missing values and uses 64-bit
  counts. It takes rank `ceil(q * n) - 1` and clamps each estimate to the observed range.
  With 0 and 845 ms, the median is zero and p95 is near 845 ms.

`Timing` owns the Nginx key encoding. The tests in `nginx-core/src/aggregate.rs` and
`request-core/src/latency.rs` check both conventions on small samples where they differ.
