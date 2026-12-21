package fingerprint

import "testing"

func TestTopLocation(t *testing.T) {
	cases := []struct {
		name    string
		payload string
		want    Location
		ok      bool
	}{
		{"python innermost in-app frame", `Traceback (most recent call last):
  File "/app/checkout/views.py", line 142, in confirm
    hold = reserve_stock(order)
  File "/app/inventory/reserve.py", line 88, in reserve_stock
    with stock_lock(order.id, timeout=2):
  File "/usr/lib/python3.12/site-packages/redis/lock.py", line 212, in acquire
    raise LockError("Unable to acquire lock")
LockTimeoutError: could not get stock lock`, Location{File: "/app/inventory/reserve.py", Line: 88, Function: "reserve_stock"}, true},
		{"java first in-app frame with package path", "java.lang.IllegalStateException: no stock\n\tat java.base/java.util.Objects.requireNonNull(Objects.java:233)\n" +
			"\tat com.acme.inventory.Reserve.reserve(Reserve.java:88)\n\tat com.acme.checkout.Confirm.run(Confirm.java:12)",
			Location{File: "com/acme/inventory/Reserve.java", Line: 88, Function: "reserve"}, true},
		{"node first in-app frame", "TypeError: x is undefined\n    at Object.<anonymous> (/srv/node_modules/lib/index.js:1:1)\n" +
			"    at reserve (/srv/app/src/reserve.js:88:12)\n    at /srv/app/src/cart.js:4:2",
			Location{File: "/srv/app/src/reserve.js", Line: 88, Function: "reserve"}, true},
		{"node anonymous frame", "Error: boom\n    at webpack:///./src/cart.ts:14:3", Location{File: "webpack:///./src/cart.ts", Line: 14}, true},
		{"only library frames", "Error\n    at x (node_modules/a/b.js:1:1)", Location{}, false},
		{"no stack", "ValueError: bad", Location{}, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, ok := TopLocation(c.payload)
			if ok != c.ok || got != c.want {
				t.Fatalf("TopLocation = %+v, %v; want %+v, %v", got, ok, c.want, c.ok)
			}
		})
	}
}
