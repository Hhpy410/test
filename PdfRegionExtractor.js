(function (global) {
  "use strict";

  // PdfRegionExtractor.js와 같은 폴더에 있는 pdf.worker.min.js 경로를 자동 감지
  var sBaseDir = "";
  if (document.currentScript && document.currentScript.src) {
    sBaseDir = document.currentScript.src.replace(/[^/]*$/, "");
  }

  var oDocCache = typeof WeakMap !== "undefined" ? new WeakMap() : null;

  async function openPdf(oFile) {
    var pdfjsLib = global.pdfjsLib;
    if (!pdfjsLib) {
      throw new Error("pdf.min.js가 먼저 로드되어야 합니다.");
    }

    // pdf.worker.min.js가 HTML Header(<script>)로 함께 로드되어 window.pdfjsWorker가 있으면
    // 별도의 workerSrc 경로 조회 없이 메모리에서 즉시 동작 (U4A/SAP MIME 경로 오류 방지)
    if (
      !global.pdfjsWorker &&
      !pdfjsLib.GlobalWorkerOptions.workerSrc &&
      sBaseDir
    ) {
      pdfjsLib.GlobalWorkerOptions.workerSrc = sBaseDir + "pdf.worker.min.js";
    }

    if (
      oDocCache &&
      oFile &&
      typeof oFile === "object" &&
      oDocCache.has(oFile)
    ) {
      return oDocCache.get(oFile);
    }

    var oBuffer = oFile instanceof File ? await oFile.arrayBuffer() : oFile;
    var oDocPromise = pdfjsLib.getDocument({
      data: new Uint8Array(oBuffer),
    }).promise;

    if (oDocCache && oFile && typeof oFile === "object") {
      oDocCache.set(oFile, oDocPromise);
    }
    return oDocPromise;
  }

  global.PdfRegionExtractor = {
    /**
     * 1. PDF 파일의 마지막 페이지 번호 반환
     * @param {File|ArrayBuffer} oFile - FileUploader에서 선택한 File 객체
     * @returns {Promise<number>} 마지막 페이지 번호
     */
    getLastPageNumber: async function (oFile) {
      var oPdfDoc = await openPdf(oFile);
      return oPdfDoc.numPages;
    },

    /**
     * 2. PDF 파일의 특정 페이지 + 좌표(x, y, w, h) 텍스트 추출
     * @param {File|ArrayBuffer} oFile - FileUploader에서 선택한 File 객체
     * @param {number} iPage - 대상 페이지 번호 (1부터 시작)
     * @param {number} x - X 좌표
     * @param {number} y - Y 좌표
     * @param {number} w - 너비
     * @param {number} h - 높이
     * @param {"normalized"|"pdfPoints"} [sUnit="normalized"] - 비율(0~1, 좌상단) 또는 PDF pt(좌하단)
     * @returns {Promise<string>} 추출된 텍스트
     */
    extractText: async function (oFile, iPage, x, y, w, h, sUnit) {
      var pdfjsLib = global.pdfjsLib;
      var oPdfDoc = await openPdf(oFile);
      var oPage = await oPdfDoc.getPage(iPage);
      var oViewport = oPage.getViewport({ scale: 1.0 });
      var oTextContent = await oPage.getTextContent();

      var rLeft, rTop, rRight, rBottom;
      if (sUnit === "pdfPoints") {
        rLeft = x;
        rRight = x + w;
        rTop = oViewport.height - (y + h);
        rBottom = oViewport.height - y;
      } else {
        rLeft = x * oViewport.width;
        rRight = (x + w) * oViewport.width;
        rTop = y * oViewport.height;
        rBottom = (y + h) * oViewport.height;
      }

      var aMatched = [];
      oTextContent.items.forEach(function (oItem) {
        if (!oItem.str || !oItem.str.trim()) {
          return;
        }
        var aTx = pdfjsLib.Util.transform(oViewport.transform, oItem.transform);
        var fFontH = Math.hypot(aTx[2], aTx[3]) || Math.abs(oItem.height) || 10;
        var fItemW = oItem.width || fFontH * 0.5 * oItem.str.length;
        var fLeft = aTx[4];
        var fTop = aTx[5] - fFontH * 0.85;
        var fRight = fLeft + fItemW;
        var fBottom = fTop + fFontH * 1.1;

        var fCenterX = (fLeft + fRight) / 2;
        var fCenterY = (fTop + fBottom) / 2;
        var fOverlapX = Math.max(
          0,
          Math.min(rRight, fRight) - Math.max(rLeft, fLeft),
        );
        var fOverlapY = Math.max(
          0,
          Math.min(rBottom, fBottom) - Math.max(rTop, fTop),
        );
        var fArea = Math.max(fItemW * (fBottom - fTop), 1);
        var bCenterIn =
          fCenterX >= rLeft &&
          fCenterX <= rRight &&
          fCenterY >= rTop &&
          fCenterY <= rBottom;

        if (bCenterIn || (fOverlapX * fOverlapY) / fArea >= 0.35) {
          aMatched.push({
            str: oItem.str,
            x: fLeft,
            y: fTop,
            height: fBottom - fTop,
          });
        }
      });

      aMatched.sort(function (a, b) {
        return a.y - b.y;
      });
      var aLines = [];
      aMatched.forEach(function (oBox) {
        var fMidY = oBox.y + oBox.height / 2;
        var aLine = aLines.find(function (line) {
          var oRef = line[0];
          return (
            Math.abs(fMidY - (oRef.y + oRef.height / 2)) <=
            Math.max(oRef.height, oBox.height) * 0.55
          );
        });
        if (aLine) {
          aLine.push(oBox);
        } else {
          aLines.push([oBox]);
        }
      });

      return aLines
        .map(function (aLine) {
          aLine.sort(function (a, b) {
            return a.x - b.x;
          });
          return aLine
            .map(function (oBox) {
              return oBox.str;
            })
            .join(" ")
            .trim();
        })
        .join("\n");
    },

    /**
     * 3. 표절검사 PDF 유형(카피킬러 / 기타)을 자동 판별하여 유사도 텍스트 추출
     * @param {File|ArrayBuffer} oFile - FileUploader에서 선택한 File 객체
     * @returns {Promise<string>} 추출된 유사도 텍스트
     */
    extractSimilarity: async function (oFileId, mText) {
      var oInput = document.getElementById(oFileId + "-fu");
      var oFile = oInput && oInput.files ? oInput.files[0] : null;
      if (!oFile) {
        return "";
      }

      var sHeader = await this.extractText(
        oFile,
        1,
        0.026,
        0.044,
        0.433,
        0.114,
      );
      var bIsCopyKiller =
        sHeader.replace(/\s+/g, "").indexOf("카피킬러") !== -1;

      var sResult = "";
      if (bIsCopyKiller) {
        sResult = await this.extractText(oFile, 1, 0.659, 0.188, 0.216, 0.068);
      } else {
        var iLastPage = await this.getLastPageNumber(oFile);
        sResult = await this.extractText(
          oFile,
          iLastPage,
          0.058,
          0.085,
          0.161,
          0.059,
        );
      }

      mText.setText(sResult);
      return sResult;
    },
  };
})(window);
