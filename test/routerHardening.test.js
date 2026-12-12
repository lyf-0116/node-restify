'use strict';
/* eslint-disable func-names */

var http = require('http');

var restify = require('../lib');
var Router = require('../lib/router');
var Chain = require('../lib/chain');
var StreamRecorder = require('./lib/streamRecorder');

if (require.cache[__dirname + '/lib/helper.js']) {
    delete require.cache[__dirname + '/lib/helper.js'];
}
var helper = require('./lib/helper.js');

var test = helper.test;

function noopHandler(req, res, next) {
    next();
}

function fakeReq(pathname) {
    return {
        method: 'GET',
        params: {},
        getUrl: function getUrl() {
            return { pathname: pathname };
        }
    };
}

function lookupName(router, pathname) {
    var req = fakeReq(pathname);
    router.lookup(req, {});
    return req.route ? req.route.name : null;
}

// Deterministic PRNG so the shuffled registration order is reproducible.
function seededShuffle(items, seed) {
    var state = seed >>> 0;
    function nextRandom() {
        state = (state * 1664525 + 1013904223) >>> 0;
        return state / 4294967296;
    }
    var out = items.slice();
    for (var i = out.length - 1; i > 0; i--) {
        var j = Math.floor(nextRandom() * (i + 1));
        var tmp = out[i];
        out[i] = out[j];
        out[j] = tmp;
    }
    return out;
}

var CANONICAL_ROUTES = [
    { name: 'root', path: '/' },
    { name: 'health', path: '/health' },
    { name: 'api-root', path: '/api' },
    { name: 'api-v1-root', path: '/api/v1' },
    { name: 'users-list', path: '/api/v1/users' },
    { name: 'user-get', path: '/api/v1/users/:id' },
    { name: 'user-posts', path: '/api/v1/users/:id/posts' },
    { name: 'user-post-get', path: '/api/v1/users/:id/posts/:postId' },
    { name: 'order-regex', path: '/api/v1/orders/:orderId([0-9]+)' },
    { name: 'users-v2', path: '/api/v2/users/:id' },
    { name: 'gw-health', path: '/gateway/health' },
    { name: 'gw-param-invoke', path: '/gateway/:svc/invoke' },
    { name: 'gw-wild', path: '/gateway/*' },
    { name: 'prefix-root', path: '/prefix' },
    { name: 'prefix-deep', path: '/prefix/deep' },
    { name: 'prefix-deep-thing', path: '/prefix/deep/thing' },
    { name: 'files-name', path: '/files/:name' },
    { name: 'files-star', path: '/files/*' },
    { name: 'static-asset', path: '/static/asset.png' },
    { name: 'static-star', path: '/static/*' },
    { name: 'metrics', path: '/metrics/prometheus' },
    { name: 'debug-section', path: '/debug/:section' }
];

var PROBE_PATHS = [
    '/',
    '/health',
    '/api/v1/users',
    '/api/v1/users/42',
    '/api/v1/users/42/posts',
    '/api/v1/users/42/posts/7',
    '/api/v1/orders/123',
    '/api/v1/orders/abc',
    '/api/v2/users/9',
    '/gateway/health',
    '/gateway/order/invoke',
    '/gateway/anything/deep',
    '/prefix',
    '/prefix/deep',
    '/prefix/deep/thing',
    '/files/report.pdf',
    '/files/a/b/c',
    '/static/asset.png',
    '/static/js/app.js',
    '/metrics/prometheus',
    '/debug/heap'
];

function buildRouteRouter(routes) {
    var router = new Router({ log: {} });
    routes.forEach(function register(route) {
        router.mount(
            {
                name: route.name,
                method: route.method || 'GET',
                path: route.path
            },
            [noopHandler]
        );
    });
    return router;
}

test(
    module,
    'same table matches the same route independent of registration order',
    function(t) {
        var canonical = buildRouteRouter(CANONICAL_ROUTES);
        var reversed = buildRouteRouter(CANONICAL_ROUTES.slice().reverse());
        var shuffled = buildRouteRouter(
            seededShuffle(CANONICAL_ROUTES, 20261212)
        );
        var shuffledAgain = buildRouteRouter(
            seededShuffle(CANONICAL_ROUTES, 987654321)
        );

        var expected = PROBE_PATHS.map(function probe(pathname) {
            return lookupName(canonical, pathname);
        });

        [reversed, shuffled, shuffledAgain].forEach(function assertOrder(
            router
        ) {
            var actual = PROBE_PATHS.map(function probe(pathname) {
                return lookupName(router, pathname);
            });
            t.deepEqual(actual, expected, 'order-independent matches');
        });

        // Explicit precedence guarantees for the scenarios from the migration.
        t.equal(
            lookupName(canonical, '/gateway/order/invoke'),
            'gw-param-invoke'
        );
        t.equal(lookupName(canonical, '/gateway/health'), 'gw-health');
        t.equal(lookupName(canonical, '/gateway/anything/deep'), 'gw-wild');
        t.equal(
            lookupName(canonical, '/prefix/deep/thing'),
            'prefix-deep-thing'
        );
        t.equal(lookupName(canonical, '/prefix/deep'), 'prefix-deep');
        t.equal(lookupName(canonical, '/files/report.pdf'), 'files-name');
        t.equal(lookupName(canonical, '/files/a/b/c'), 'files-star');
        t.equal(lookupName(canonical, '/static/asset.png'), 'static-asset');
        t.equal(lookupName(canonical, '/api/v1/orders/123'), 'order-regex');
        t.equal(lookupName(canonical, '/api/v1/orders/abc'), null);

        // Method is part of the route key.
        var postRouter = new Router({ log: {} });
        postRouter.mount(
            { name: 'users-create', method: 'POST', path: '/api/v1/users' },
            [noopHandler]
        );
        t.equal(lookupName(postRouter, '/api/v1/users'), null);
        var postReq = fakeReq('/api/v1/users');
        postReq.method = 'POST';
        postRouter.lookup(postReq, {});
        t.equal(postReq.route.name, 'users-create');

        t.done();
    }
);

test(
    module,
    'named catch-all captures slash-bearing and encoded params fully',
    function(t) {
        var router = new Router({ log: {} });
        router.mount(
            { name: 'files-catch-all', method: 'GET', path: '/files/:path*' },
            [noopHandler]
        );
        router.mount(
            { name: 'files-plain', method: 'GET', path: '/plain/:name' },
            [noopHandler]
        );

        function paramsFor(pathname) {
            var req = fakeReq(pathname);
            router.lookup(req, {});
            return req.params;
        }

        var multiSlash = paramsFor('/files/a/b/c');
        t.equal(multiSlash.path, 'a/b/c');
        t.equal(multiSlash['*'], 'a/b/c');

        var encodedSlash = paramsFor('/files/folder%2Fsub%2Ffile.txt');
        t.equal(encodedSlash.path, 'folder/sub/file.txt');

        var encodedSpace = paramsFor('/files/a%20b/c-d_e.txt');
        t.equal(encodedSpace.path, 'a b/c-d_e.txt');

        var unicode = paramsFor('/files/%E4%B8%AD%E6%96%87/%E8%B7%AF%E5%BE%84');
        t.equal(unicode.path, '中文/路径');

        // A plain segment parameter keeps single-segment semantics.
        var plainReq = fakeReq('/plain/a/b');
        t.equal(router.lookup(plainReq, {}), undefined);

        // Removal must unwire the normalized wildcard registration.
        t.ok(router.unmount('files-catch-all'));
        t.equal(lookupName(router, '/files/a/b/c'), null);

        t.done();
    }
);

test(
    module,
    'Chain routes a synchronous throw through later error middleware',
    function(t) {
        var chain = new Chain({ captureSyncThrows: true });
        var calls = [];

        chain.add(function firstHandler(req, res, next) {
            calls.push('first');
            next();
        });
        chain.add(function throwingHandler(req, res, next) {
            calls.push('throw');
            throw new Error('direct-chain-boom');
        });
        chain.add(function normalAfter(req, res, next) {
            calls.push('normal-after');
            next();
        });
        chain.add(function errorHandler(err, req, res, next) {
            calls.push('error:' + err.message);
            next();
        });

        var mockReq = {
            startHandlerTimer: function start() {},
            endHandlerTimer: function end() {},
            connectionState: function state() {
                return '';
            }
        };

        chain.run(mockReq, {}, function done(err) {
            t.equal(err, undefined);
            t.deepEqual(calls, ['first', 'throw', 'error:direct-chain-boom']);
            t.done();
        });
    }
);

test(module, 'Chain treats a falsy synchronous throw as an error', function(t) {
    var chain = new Chain({ captureSyncThrows: true });
    chain.add(function throwingNull(req, res, next) {
        throw null; // eslint-disable-line no-throw-literal
    });

    var mockReq = {
        startHandlerTimer: function start() {},
        endHandlerTimer: function end() {},
        connectionState: function state() {
            return '';
        }
    };

    chain.run(mockReq, {}, function done(err) {
        t.strictEqual(err, null);
        t.done();
    });
});

function startLoggedServer(options, buildRoutes, callback) {
    var buffer = new StreamRecorder();
    var log = helper.getLog('router-hardening', buffer, 'info');
    var server = restify.createServer(
        Object.assign({ log: log }, options || {})
    );
    buildRoutes(server);
    server.listen(0, '127.0.0.1', function listening() {
        callback(server, buffer);
    });
}

function httpGet(port, pathname, callback) {
    var req = http.request(
        {
            host: '127.0.0.1',
            port: port,
            path: pathname,
            method: 'GET',
            agent: false
        },
        function onResponse(res) {
            var body = '';
            res.setEncoding('utf8');
            res.on('data', function onData(chunk) {
                body += chunk;
            });
            res.on('end', function onEnd() {
                callback(null, res.statusCode, body);
            });
        }
    );
    req.on('error', callback);
    req.end();
}

function waitForLog(buffer, predicate, callback) {
    var elapsed = 0;
    var timer = setInterval(function poll() {
        var match = buffer.records.filter(predicate)[0];
        if (match) {
            clearInterval(timer);
            callback(null, match);
        } else if (elapsed >= 1000) {
            clearInterval(timer);
            callback(new Error('timed out waiting for log record'));
        }
        elapsed += 10;
    }, 10);
}

function closeServer(t, server, callback) {
    server.close(function closed() {
        callback();
    });
}

test(
    module,
    'unhandled handler throw returns 500 and writes an error log',
    function(t) {
        var ranAfterThrow = false;

        startLoggedServer(
            {},
            function build(server) {
                server.get({ name: 'throw-route', path: '/boom' }, [
                    function firstHandler(req, res, next) {
                        next();
                    },
                    function boomHandler(req, res, next) {
                        throw new Error('chain-boom');
                    },
                    function afterHandler(req, res, next) {
                        ranAfterThrow = true;
                        res.send(200);
                        next();
                    }
                ]);
            },
            function ready(server, buffer) {
                var finished = false;
                function finish(err) {
                    if (finished) {
                        return;
                    }
                    finished = true;
                    closeServer(t, server, function closed() {
                        if (err) {
                            t.ok(false, err.stack || err.message);
                        }
                        t.done();
                    });
                }

                httpGet(server.address().port, '/boom', function gotResponse(
                    clientErr,
                    statusCode,
                    body
                ) {
                    try {
                        t.ifError(clientErr);
                        t.equal(statusCode, 500);
                        t.ok(
                            body.indexOf('chain-boom') !== -1,
                            'error body should mention the failure message'
                        );
                        t.equal(ranAfterThrow, false);

                        waitForLog(
                            buffer,
                            function isHandlerError(record) {
                                return record.msg === 'handler chain error';
                            },
                            function gotLog(logErr, record) {
                                try {
                                    t.ifError(logErr);
                                    t.equal(record.err.message, 'chain-boom');
                                    t.equal(record.handler, 'boomHandler');
                                    t.equal(record.path, '/boom');
                                    t.equal(record.route, 'throw-route');
                                    t.equal(record.uncaught, false);
                                    finish();
                                } catch (assertErr) {
                                    finish(assertErr);
                                }
                            }
                        );
                    } catch (assertErr) {
                        finish(assertErr);
                    }
                });
            }
        );
    }
);

test(
    module,
    'downstream error middleware runs after a synchronous throw',
    function(t) {
        var calls = [];

        startLoggedServer(
            {},
            function build(server) {
                server.get({ name: 'recover-route', path: '/recover' }, [
                    function firstHandler(req, res, next) {
                        calls.push('first');
                        next();
                    },
                    function boomHandler(req, res, next) {
                        calls.push('boom');
                        throw new Error('recover-boom');
                    },
                    function normalAfter(req, res, next) {
                        calls.push('normal-after');
                        res.send(200);
                        next();
                    },
                    function errorMiddleware(err, req, res, next) {
                        calls.push('error:' + err.message);
                        res.statusCode = 418;
                        res.send({ recovered: err.message });
                        next();
                    }
                ]);
            },
            function ready(server) {
                var finished = false;
                function finish() {
                    if (finished) {
                        return;
                    }
                    finished = true;
                    closeServer(t, server, function closed() {
                        t.done();
                    });
                }

                httpGet(server.address().port, '/recover', function gotResponse(
                    clientErr,
                    statusCode,
                    body
                ) {
                    try {
                        t.ifError(clientErr);
                        t.equal(statusCode, 418);
                        t.deepEqual(JSON.parse(body), {
                            recovered: 'recover-boom'
                        });
                        t.deepEqual(calls, [
                            'first',
                            'boom',
                            'error:recover-boom'
                        ]);
                        finish();
                    } catch (assertErr) {
                        t.ok(false, assertErr.stack || assertErr.message);
                        finish();
                    }
                });
            }
        );
    }
);

test(
    module,
    'next(err) without error middleware is logged once at the error funnel',
    function(t) {
        startLoggedServer(
            {},
            function build(server) {
                server.get(
                    { name: 'next-err-route', path: '/next-err' },
                    function handler(req, res, next) {
                        next(new Error('next-boom'));
                    }
                );
            },
            function ready(server, buffer) {
                var finished = false;
                function finish(err) {
                    if (finished) {
                        return;
                    }
                    finished = true;
                    closeServer(t, server, function closed() {
                        if (err) {
                            t.ok(false, err.stack || err.message);
                        }
                        t.done();
                    });
                }

                httpGet(
                    server.address().port,
                    '/next-err',
                    function gotResponse(clientErr, statusCode) {
                        try {
                            t.ifError(clientErr);
                            t.equal(statusCode, 500);
                            waitForLog(
                                buffer,
                                function isHandlerError(record) {
                                    return (
                                        record.msg === 'handler chain error' &&
                                        record.err &&
                                        record.err.message === 'next-boom'
                                    );
                                },
                                function gotLog(logErr) {
                                    try {
                                        t.ifError(logErr);
                                        var records = buffer.records.filter(
                                            function isHandlerError(record) {
                                                return (
                                                    record.msg ===
                                                    'handler chain error'
                                                );
                                            }
                                        );
                                        t.equal(records.length, 1);
                                        finish();
                                    } catch (assertErr) {
                                        finish(assertErr);
                                    }
                                }
                            );
                        } catch (assertErr) {
                            finish(assertErr);
                        }
                    }
                );
            }
        );
    }
);

test(module, 'domain-backed throws are also recorded in the log', function(t) {
    startLoggedServer(
        { handleUncaughtExceptions: true },
        function build(server) {
            server.get(
                { name: 'domain-route', path: '/domain-boom' },
                function handler(req, res, next) {
                    throw new Error('domain-boom');
                }
            );
        },
        function ready(server, buffer) {
            var finished = false;
            function finish(err) {
                if (finished) {
                    return;
                }
                finished = true;
                closeServer(t, server, function closed() {
                    if (err) {
                        t.ok(false, err.stack || err.message);
                    }
                    t.done();
                });
            }

            httpGet(server.address().port, '/domain-boom', function gotResponse(
                clientErr,
                statusCode
            ) {
                try {
                    t.ifError(clientErr);
                    t.equal(statusCode, 500);
                    waitForLog(
                        buffer,
                        function isDomainError(record) {
                            return (
                                record.msg === 'handler chain error' &&
                                record.err &&
                                record.err.message === 'domain-boom'
                            );
                        },
                        function gotLog(logErr, record) {
                            try {
                                t.ifError(logErr);
                                t.equal(record.uncaught, true);
                                finish();
                            } catch (assertErr) {
                                finish(assertErr);
                            }
                        }
                    );
                } catch (assertErr) {
                    finish(assertErr);
                }
            });
        }
    );
});

test(
    module,
    '404 routing misses do not produce handler-error log records',
    function(t) {
        startLoggedServer(
            {},
            function build(server) {
                server.get('/existing', function handler(req, res, next) {
                    res.send(200);
                    next();
                });
            },
            function ready(server, buffer) {
                httpGet(
                    server.address().port,
                    '/does-not-exist',
                    function gotResponse(clientErr, statusCode) {
                        try {
                            t.ifError(clientErr);
                            t.equal(statusCode, 404);
                            setTimeout(function assertNoLog() {
                                var errorRecords = buffer.records.filter(
                                    function isHandlerError(record) {
                                        return (
                                            record.msg === 'handler chain error'
                                        );
                                    }
                                );
                                t.equal(errorRecords.length, 0);
                                closeServer(t, server, function closed() {
                                    t.done();
                                });
                            }, 50);
                        } catch (assertErr) {
                            closeServer(t, server, function closed() {
                                t.ok(
                                    false,
                                    assertErr.stack || assertErr.message
                                );
                                t.done();
                            });
                        }
                    }
                );
            }
        );
    }
);

test(
    module,
    'large route table lookup stays deterministic and correct',
    function(t) {
        var routeCount = 600;
        var routers = [new Router({ log: {} }), new Router({ log: {} })];

        for (var i = 0; i < routeCount; i++) {
            var path;
            var name;
            if (i % 10 === 0) {
                path = '/svc' + i + '/:id/items/:itemId';
                name = 'param-' + i;
            } else if (i % 17 === 0) {
                path = '/prefix' + (i % 5) + '/deep/' + i + '/*';
                name = 'wild-' + i;
            } else {
                path = '/svc' + i + '/orders/' + i;
                name = 'static-' + i;
            }
            routers[0].mount({ name: name, method: 'GET', path: path }, [
                noopHandler
            ]);
            routers[1].mount({ name: name, method: 'GET', path: path }, [
                noopHandler
            ]);
        }

        var probes = [];
        for (var k = 0; k < 200; k++) {
            var idx = (k * 37) % routeCount;
            if (idx % 10 === 0) {
                probes.push('/svc' + idx + '/42/items/7');
            } else if (idx % 17 === 0) {
                probes.push('/prefix' + (idx % 5) + '/deep/' + idx + '/a/b/c');
            } else {
                probes.push('/svc' + idx + '/orders/' + idx);
            }
        }

        var first = probes.map(function probe(p) {
            return lookupName(routers[0], p);
        });
        var second = probes.map(function probe(p) {
            return lookupName(routers[1], p);
        });
        t.deepEqual(second, first);
        t.ok(
            first.every(function matched(routeName) {
                return typeof routeName === 'string' && routeName.length > 0;
            })
        );

        // Repeated lookups on the same table are stable.
        var again = probes.map(function probe(p) {
            return lookupName(routers[0], p);
        });
        t.deepEqual(again, first);

        t.done();
    }
);
