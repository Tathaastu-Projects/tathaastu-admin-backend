const { createModel } = require("../lib/fileDb");

/**
 * Customer return / replacement requests for store orders.
 * Collection: store_return_requests
 */
module.exports = createModel("store_return_requests");
