#!/usr/bin/env node
'use strict';

/*
 * Router hardening stress / verification script.
 *
 * Verifies the guarantees required after migrating a large gateway route table
 * onto the restify radix registry:
 *   1. the same table resolves every probe to the same route regardless of the
 *      order in which routes were registered;
 *   2. more specific static / parameter / prefix routes win deterministically;
 *   3. lookup cost scales with the length of the request path (radix walk),
 *      not with the number of registered routes;
 *   4. repeated lookups and thousands of HTTP requests do not accumulate
 *      memory (heap after GC stays flat).
 *
 * Run:  node --expose-gc bench/router-hardening-stress.js
 */

var http = require('http');
var pino = require('pino');

var RouterRegistryRadix = require('../lib/routerRegistryRadix');
var Chain = require('../lib/chain');
var restify = require('../lib');

var failures = [];

function assert(condition, message) {
    if (!condition) {
        failures.push(message);
        console.error('  FAIL: ' + message);
    }
}

function noopHandler(req, res, next) {
    next();
}

function makeRoute(name, method, path) {
    return {
        name: name,
        method: method,
        path: path,
        spec: { name: name, method: method, path: path },
        chain: new Chain()
    };
}

function buildLargeTable(count, seedOrder) {
    var routes = [];
    for (var i = 0; i < count; i++) {
        if (i % 10 === 0) {
            routes.push(
                makeRoute(
                    'param-' + i,
                    'GET',
                    '/svc' + i + '/:id/items/:itemId'
                )
            );
        } else if (i % 17 === 0) {
            routes.push(
                makeRoute(
                    'wild-' + i,
                    'GET',
                    '/prefix' + (i % 5) + '/deep/' + i + '/*'
                )
            );
        } else if (i % 23 === 0) {
            routes.push(
                makeRoute(
                    'regex-' + i,
                    'GET',
                    '/orders/' + i + '/:orderId([0-9]+)'
                )
            );
        } else {
            routes.push(
                makeRoute('static-' + i, 'GET', '/svc' + i + '/orders/' + i)
            );
        }
    }

    if (seedOrder) {
        var state = seedOrder >>> 0;
        for (var j = routes.length - 1; j > 0; j--) {
            state = (state * 1664525 + 1013904223) >>> 0;
            var k = Math.floor((state / 4294967296) * (j + 1));
            var tmp = routes[j];
            routes[j] = routes[k];
            routes[k] = tmp;
        }
    }

    var registry = new RouterRegistryRadix({});
    routes.forEach(function add(route) {
        route.chain.add(noopHandler);
        registry.add(route);
    });
    return { registry: registry, routes: routes };
}

function probePaths(count) {
    var probes = [];
    for (var i = 0; i < 400; i++) {
        var idx = (i * 37) % count;
        if (idx % 10 === 0) {
            probes.push({
                path: '/svc' + idx + '/42/items/7',
                expect: 'param-' + idx
            });
        } else if (idx % 17 === 0) {
            probes.push({
                path: '/prefix' + (idx % 5) + '/deep/' + idx + '/a/b/c',
                expect: 'wild-' + idx
            });
        } else if (idx % 23 === 0) {
            probes.push({
                path: '/orders/' + idx + '/' + (1000 + i),
                expect: 'regex-' + idx
            });
        } else {
            probes.push({
                path: '/svc' + idx + '/orders/' + idx,
                expect: 'static-' + idx
            });
        }
    }
    return probes;
}

function matchName(registry, pathname, method) {
    var result = registry.lookup(method || 'GET', pathname);
    return result ? result.route.name : null;
}

function verifyOrderIndependence() {
    console.log('\n[1] registration-order independence (1200 routes)');
    var canonical = buildLargeTable(1200, 0);
    var shuffled = buildLargeTable(1200, 20261212);
    var probes = probePaths(1200);

    var mismatches = 0;
    var wrongExpected = 0;
    probes.forEach(function forEachProbe(probe) {
        var a = matchName(canonical.registry, probe.path);
        var b = matchName(shuffled.registry, probe.path);
        if (a !== b) {
            mismatches++;
            if (mismatches <= 5) {
                console.error('  order mismatch', probe.path, a, b);
            }
        }
        if (a !== probe.expect) {
            wrongExpected++;
            if (wrongExpected <= 5) {
                console.error(
                    '  wrong winner',
                    probe.path,
                    'expected',
                    probe.expect,
                    'got',
                    a
                );
            }
        }
    });
    assert(
        mismatches === 0,
        'matches differ across registration orders (' + mismatches + ')'
    );
    assert(
        wrongExpected === 0,
        'specificity/priority winners wrong (' + wrongExpected + ')'
    );
    console.log(
        '  probes=' +
            probes.length +
            ' order-mismatches=' +
            mismatches +
            ' wrong-winners=' +
            wrongExpected
    );
}

function measureScaling() {
    console.log('\n[2] lookup cost vs route count and path length');
    var sizes = [1000, 3000, 6000];
    var perSize = {};

    sizes.forEach(function forSize(size) {
        var table = buildLargeTable(size, 0);
        var probes = probePaths(size).map(function toPath(p) {
            return p.path;
        });
        var iterations = 100000;

        for (var warm = 0; warm < 5000; warm++) {
            matchName(table.registry, probes[warm % probes.length]);
        }

        var start = process.hrtime.bigint();
        var hits = 0;
        for (var i = 0; i < iterations; i++) {
            if (matchName(table.registry, probes[i % probes.length])) {
                hits++;
            }
        }
        var elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
        var nsPerLookup = (elapsedMs * 1e6) / iterations;
        perSize[size] = nsPerLookup;
        console.log(
            '  routes=' +
                size +
                ' lookups=' +
                iterations +
                ' hits=' +
                hits +
                ' ' +
                elapsedMs.toFixed(1) +
                'ms' +
                '  ' +
                nsPerLookup.toFixed(0) +
                ' ns/lookup'
        );
        assert(hits === iterations, 'all probes must match at size ' + size);
    });

    // Radix lookup walks path segments; doubling/tripling the route table
    // must not make per-lookup cost grow proportionally with route count.
    var ratio = perSize[6000] / perSize[1000];
    console.log(
        '  ns/lookup ratio 6000/1000 routes = ' +
            ratio.toFixed(2) +
            ' (route count grew 6x; expected sub-linear)'
    );
    assert(
        ratio < 4,
        'lookup cost grew with route count (ratio=' + ratio.toFixed(2) + ')'
    );

    // Cost follows input length: a deep path walks more nodes than a short one.
    var table = buildLargeTable(1200, 0);
    var shortPath = '/svc1/orders/1';
    var longPath = '/prefix2/deep/17/' + 'seg/'.repeat(12) + 'end';
    assert(
        matchName(table.registry, longPath) === 'wild-17',
        'deep wildcard probe must match'
    );

    function benchPath(path, iters) {
        var s = process.hrtime.bigint();
        for (var i = 0; i < iters; i++) {
            matchName(table.registry, path);
        }
        return (Number(process.hrtime.bigint() - s) / 1e6 / iters) * 1e6;
    }
    var shortNs = benchPath(shortPath, 100000);
    var longNs = benchPath(longPath, 100000);
    console.log(
        '  path-length sensitivity: short=' +
            shortNs.toFixed(0) +
            ' ns  long(~17 segments)=' +
            longNs.toFixed(0) +
            ' ns' +
            '  ratio=' +
            (longNs / shortNs).toFixed(2)
    );
    assert(longNs > shortNs * 0.5, 'long path lookup should not be cheaper');
}

function measureRegistryMemory() {
    console.log('\n[3] registry memory stability over repeated lookups');
    if (typeof global.gc !== 'function') {
        console.log('  skipped: run with --expose-gc for heap measurements');
        return;
    }
    var table = buildLargeTable(1200, 0);
    var probes = probePaths(1200).map(function toPath(p) {
        return p.path;
    });

    global.gc();
    var before = process.memoryUsage().heapUsed;
    for (var i = 0; i < 300000; i++) {
        var result = table.registry.lookup('GET', probes[i % probes.length]);
        if (!result) {
            throw new Error('probe missed during memory run');
        }
    }
    global.gc();
    var after = process.memoryUsage().heapUsed;
    var deltaMb = (after - before) / 1048576;
    console.log(
        '  heap before=' +
            (before / 1048576).toFixed(1) +
            'MB' +
            ' after=' +
            (after / 1048576).toFixed(1) +
            'MB' +
            ' delta=' +
            deltaMb.toFixed(2) +
            'MB after 300k lookups'
    );
    assert(
        deltaMb < 30,
        'registry heap grew ' +
            deltaMb.toFixed(2) +
            'MB across repeated lookups (possible accumulation)'
    );
}

function measureHttpMemory(done) {
    console.log('\n[4] end-to-end HTTP memory stability (20k requests)');
    var server = restify.createServer({
        log: pino({ level: 'silent' }),
        name: 'router-stress'
    });
    var count = 1200;
    function stressHandler(req, res, next) {
        res.send({ route: req.route.name });
        next();
    }
    function registerStressRoute(index) {
        var path;
        if (index % 10 === 0) {
            path = '/svc' + index + '/:id/items/:itemId';
        } else if (index % 17 === 0) {
            path = '/prefix' + (index % 5) + '/deep/' + index + '/*';
        } else if (index % 23 === 0) {
            path = '/orders/' + index + '/:orderId([0-9]+)';
        } else {
            path = '/svc' + index + '/orders/' + index;
        }
        server.get({ name: 'stress-' + index, path: path }, stressHandler);
    }
    for (var i = 0; i < count; i++) {
        registerStressRoute(i);
    }

    server.listen(0, '127.0.0.1', function listening() {
        var port = server.address().port;
        var agent = new http.Agent({ keepAlive: true, maxSockets: 8 });
        var probes = probePaths(count);
        var total = 20000;
        var completed = 0;
        var bad = 0;
        var nextIndex = 0;
        var concurrency = 16;

        if (typeof global.gc === 'function') {
            global.gc();
        }
        var before = process.memoryUsage().heapUsed;
        var started = process.hrtime.bigint();

        function sendNext() {
            if (nextIndex >= total) {
                return;
            }
            var index = nextIndex++;
            var probe = probes[index % probes.length];
            var req = http.request(
                {
                    host: '127.0.0.1',
                    port: port,
                    path: probe.path,
                    method: 'GET',
                    agent: agent
                },
                function onResponse(res) {
                    res.resume();
                    res.on('end', function onEnd() {
                        if (res.statusCode !== 200) {
                            bad++;
                        }
                        completed++;
                        if (completed === total) {
                            finish();
                        } else {
                            sendNext();
                        }
                    });
                }
            );
            req.on('error', function onError() {
                bad++;
                completed++;
                if (completed === total) {
                    finish();
                } else {
                    sendNext();
                }
            });
            req.end();
        }

        for (var worker = 0; worker < concurrency; worker++) {
            sendNext();
        }

        function finish() {
            var elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
            agent.destroy();
            server.close(function closed() {
                if (typeof global.gc === 'function') {
                    global.gc();
                }
                var after = process.memoryUsage().heapUsed;
                var deltaMb = (after - before) / 1048576;
                console.log(
                    '  requests=' +
                        total +
                        ' bad=' +
                        bad +
                        ' elapsed=' +
                        elapsedMs.toFixed(0) +
                        'ms' +
                        '  ' +
                        (total / (elapsedMs / 1000)).toFixed(0) +
                        ' req/s'
                );
                console.log(
                    '  heap before=' +
                        (before / 1048576).toFixed(1) +
                        'MB after=' +
                        (after / 1048576).toFixed(1) +
                        'MB delta=' +
                        deltaMb.toFixed(2) +
                        'MB'
                );
                assert(bad === 0, bad + ' HTTP requests returned non-200');
                if (typeof global.gc === 'function') {
                    assert(
                        deltaMb < 80,
                        'HTTP heap grew ' +
                            deltaMb.toFixed(2) +
                            'MB after repeated traffic (possible leak)'
                    );
                }
                done();
            });
        }
    });
}

function main() {
    verifyOrderIndependence();
    measureScaling();
    measureRegistryMemory();
    measureHttpMemory(function httpDone() {
        console.log(
            '\n' +
                (failures.length === 0
                    ? 'ALL STRESS CHECKS PASSED'
                    : failures.length + ' STRESS CHECK(S) FAILED')
        );
        process.exit(failures.length === 0 ? 0 : 1);
    });
}

main();
