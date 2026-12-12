package fingerprint

// Fixtures are the stack traces the Fingerprint tests read, shared with the
// stack parser's agreement test.
var Fixtures = map[string]string{
	"python":              pythonTrace,
	"java":                javaTrace,
	"node":                nodeTrace,
	"python chain":        "Traceback (most recent call last):\n  File \"/app/a.py\", line 1, in inner\nKeyError: 1\n\nDuring handling of the above exception, another exception occurred:\n\nTraceback (most recent call last):\n  File \"/app/b.py\", line 2, in outer\n    inner()\n  File \"/usr/lib/python3.12/site-packages/x.py\", line 3, in wrap\nValueError: 2",
	"python all library":  "Traceback (most recent call last):\n  File \"/usr/lib/python3.12/site-packages/x.py\", line 3, in wrap\nValueError: 2",
	"java caused by":      "java.lang.RuntimeException: wrapped\n\tat java.base/java.lang.Thread.run(Thread.java:1)\nCaused by: java.io.IOException: x\n\tat com.shop.Store.read(Store.java:9)",
	"node caused by":      "Error: outer\n    at /app/node_modules/x/index.js:1:2\nCaused by: Error: inner\n    at readFile (/app/src/io.js:4:5)",
	"node no function":    "Error: boom\n    at /app/src/server.js:7:3",
	"node async":          "Error: boom\n    at async handler (/app/src/server.js:7:3)",
	"node new":            "Error: boom\n    at new Order (/app/src/order.js:3:9)",
	"no frames":           "just text",
	"python helper trace": "Traceback (most recent call last):\n  File \"/srv/app.py\", line 7, in work\n    boom()\nValueError: boom",
}
