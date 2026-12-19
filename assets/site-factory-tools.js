"use strict";

/*
 * Industry-neutral calculator runtime for static programmatic tool pages.
 * Config comes from the page's JSON script tag; expressions are parsed locally
 * and never passed to eval/Function.
 */
(function () {
  function tokenize(expression) {
    const tokens = [];
    const pattern = /\s*(\d+(?:\.\d+)?|[A-Za-z_][A-Za-z0-9_]*|[()+\-*/,])/g;
    let position = 0;
    while (position < expression.length) {
      pattern.lastIndex = position;
      const match = pattern.exec(expression);
      if (!match || match.index !== position) throw new Error("invalid expression");
      tokens.push(match[1]);
      position = pattern.lastIndex;
    }
    return tokens;
  }

  function createParser(tokens) {
    let index = 0;
    const peek = () => tokens[index];
    const next = () => tokens[index++];
    const expect = (value) => {
      if (next() !== value) throw new Error("expected " + value);
    };

    function parseExpression(values) {
      let value = parseTerm(values);
      while (peek() === "+" || peek() === "-") {
        const operator = next();
        const right = parseTerm(values);
        value = operator === "+" ? value + right : value - right;
      }
      return value;
    }

    function parseTerm(values) {
      let value = parseUnary(values);
      while (peek() === "*" || peek() === "/") {
        const operator = next();
        const right = parseUnary(values);
        if (operator === "/" && right === 0) throw new Error("division by zero");
        value = operator === "*" ? value * right : value / right;
      }
      return value;
    }

    function parseUnary(values) {
      if (peek() === "-") {
        next();
        return -parseUnary(values);
      }
      if (peek() === "+") {
        next();
        return parseUnary(values);
      }
      return parsePrimary(values);
    }

    function parsePrimary(values) {
      const token = next();
      if (token === undefined) throw new Error("unexpected end");
      if (token === "(") {
        const value = parseExpression(values);
        expect(")");
        return value;
      }
      if (/^\d/.test(token)) return Number(token);
      if (/^[A-Za-z_]/.test(token)) {
        if (!Object.prototype.hasOwnProperty.call(values, token)) throw new Error("unknown variable " + token);
        return values[token];
      }
      throw new Error("unexpected token " + token);
    }

    return {
      evaluate(values) {
        const result = parseExpression(values);
        if (index !== tokens.length || !Number.isFinite(result)) throw new Error("invalid result");
        return result;
      },
    };
  }

  function evaluate(expression, values) {
    return createParser(tokenize(expression)).evaluate(values);
  }

  function format(value, kind, locale, currency) {
    if (!Number.isFinite(value)) return "--";
    if (kind === "percent") return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value) + "%";
    if (kind === "currency") {
      return new Intl.NumberFormat(locale, { style: "currency", currency: currency || "USD", maximumFractionDigits: 2 }).format(value);
    }
    return new Intl.NumberFormat(locale, { maximumFractionDigits: 4 }).format(value);
  }

  function readInputs(root) {
    const values = {};
    root.querySelectorAll("[data-sf-field]").forEach((input) => {
      const parsed = Number(input.value);
      const min = Number(input.min);
      const max = Number(input.max);
      if (!Number.isFinite(parsed) || parsed < min || parsed > max) throw new Error("invalid input " + input.name);
      values[input.name] = parsed;
    });
    return values;
  }

  function calculate(root, config) {
    const outputs = {};
    const values = readInputs(root);
    config.outputs.forEach((output) => {
      outputs[output.id] = evaluate(output.expression, { ...values, ...outputs });
    });
    root.querySelectorAll("[data-sf-output]").forEach((node) => {
      const id = node.dataset.sfOutput;
      const output = config.outputs.find((item) => item.id === id);
      node.textContent = format(outputs[id], output ? output.format : "number", config.locale, config.currency);
    });
    root.dispatchEvent(new CustomEvent("sf-tool-result", { detail: { values, outputs } }));
  }

  function init() {
    document.querySelectorAll("[data-sf-tool]").forEach((root) => {
      const source = document.getElementById(root.dataset.sfTool);
      if (!source) return;
      let config;
      try {
        config = JSON.parse(source.textContent);
      } catch (error) {
        return;
      }
      const form = root.querySelector("form");
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        try {
          calculate(root, config);
        } catch (error) {
          root.querySelector("[data-sf-error]").textContent = config.invalidInput || "Please check the input values.";
        }
      });
      form.addEventListener("input", () => {
        root.querySelector("[data-sf-error]").textContent = "";
      });
      form.addEventListener("reset", () => {
        setTimeout(() => calculate(root, config), 0);
      });
      calculate(root, config);
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
